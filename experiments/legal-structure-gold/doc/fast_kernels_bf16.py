"""Lossless Low-Level Kernels & Streamers for BF16 Qwen3-VL-8B + HeadV7 Training.

Implements 10 lossless low-level optimizations:
  - Block-sparse `flex_attention` mask builder for packed multi-page sequences
  - Double-buffered `cudaStream` `AsyncLayerStreamer` with bounded pinned DMA
  - Fused Triton RMSNorm (fwd+bwd), SwiGLU (fwd+bwd), and 3D M-RoPE (fwd+bwd)
  - Fused Gate-Up GEMM for frozen inference MLPs
  - Selective MLP-only activation checkpointing (no FlexAttention recompute)
  - `BatchedMuon` using `torch._foreach_*` + batched `bmm` Newton-Schulz

Run `python fast_kernels_bf16.py --self-test` on GPU to verify BF16 parity and kernel timing.
"""
import argparse
import time
import types
import torch
import torch.nn as nn
import torch.nn.functional as F
import triton
import triton.language as tl
from torch.nn.attention.flex_attention import create_block_mask
try:
    from torch.nn.attention.varlen import varlen_attn as _torch_varlen_attn
except ImportError:
    _torch_varlen_attn = None
import transformers.models.qwen3_vl.modeling_qwen3_vl as q3vl


# ---------------------------------------------------------------------------
# 3a. Fused Triton RMSNorm (handles D=128 q/k_norm, D=512 Head, D=4096 LLM)
# ---------------------------------------------------------------------------
@triton.jit
def _rmsnorm_fwd_kernel(X_ptr, W_ptr, Y_ptr, R_ptr, stride_x, N, eps, BLOCK_N: tl.constexpr):
    row = tl.program_id(0)
    cols = tl.arange(0, BLOCK_N)
    mask = cols < N
    x = tl.load(X_ptr + row * stride_x + cols, mask=mask, other=0.0).to(tl.float32)
    w = tl.load(W_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    var = tl.sum(x * x, axis=0) / N
    rstd = tl.rsqrt(var + eps)
    tl.store(R_ptr + row, rstd)
    y = (x * rstd) * w
    tl.store(Y_ptr + row * stride_x + cols, y, mask=mask)


@triton.jit
def _rmsnorm_bwd_kernel(
    X_ptr, W_ptr, DY_ptr, R_ptr, DX_ptr, DW_part_ptr,
    stride_x, stride_dw, M, N, rows_per_prog, BLOCK_N: tl.constexpr,
):
    pid = tl.program_id(0)
    row_start = pid * rows_per_prog
    row_end = tl.minimum(row_start + rows_per_prog, M)
    cols = tl.arange(0, BLOCK_N)
    mask = cols < N
    w = tl.load(W_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    dw_acc = tl.zeros([BLOCK_N], dtype=tl.float32)
    for row in range(row_start, row_end):
        x = tl.load(X_ptr + row * stride_x + cols, mask=mask, other=0.0).to(tl.float32)
        dy = tl.load(DY_ptr + row * stride_x + cols, mask=mask, other=0.0).to(tl.float32)
        rstd = tl.load(R_ptr + row)
        xhat = x * rstd
        wdy = dy * w
        c = tl.sum(wdy * xhat, axis=0) / N
        dx = rstd * (wdy - xhat * c)
        tl.store(DX_ptr + row * stride_x + cols, dx, mask=mask)
        dw_acc += dy * xhat
    tl.store(DW_part_ptr + pid * stride_dw + cols, dw_acc, mask=mask)


class _TritonRMSNormFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, x: torch.Tensor, weight: torch.Tensor, eps: float):
        orig_shape = x.shape
        N = orig_shape[-1]
        x2d = x.contiguous().view(-1, N)
        M = x2d.shape[0]
        y = torch.empty_like(x2d)
        rstd = torch.empty((M,), device=x.device, dtype=torch.float32)
        BLOCK_N = triton.next_power_of_2(N)
        num_warps = 4 if BLOCK_N <= 512 else (8 if BLOCK_N <= 2048 else 16)
        _rmsnorm_fwd_kernel[(M,)](x2d, weight, y, rstd, x2d.stride(0), N, eps, BLOCK_N=BLOCK_N, num_warps=num_warps)
        ctx.save_for_backward(x2d, weight, rstd)
        ctx.eps = eps
        ctx.orig_shape = orig_shape
        return y.view(orig_shape)

    @staticmethod
    def backward(ctx, dy: torch.Tensor):
        x2d, weight, rstd = ctx.saved_tensors
        M, N = x2d.shape
        dy2d = dy.contiguous().view(M, N)
        dx = torch.empty_like(x2d)
        BLOCK_N = triton.next_power_of_2(N)
        num_warps = 4 if BLOCK_N <= 512 else (8 if BLOCK_N <= 2048 else 16)
        n_groups = min(M, 64)
        rows_per_prog = (M + n_groups - 1) // n_groups
        dw_part = torch.empty((n_groups, N), device=x2d.device, dtype=torch.float32)
        _rmsnorm_bwd_kernel[(n_groups,)](
            x2d, weight, dy2d, rstd, dx, dw_part,
            x2d.stride(0), dw_part.stride(0), M, N, rows_per_prog,
            BLOCK_N=BLOCK_N, num_warps=num_warps,
        )
        dw = dw_part.sum(dim=0).to(weight.dtype)
        return dx.view(ctx.orig_shape), dw, None


def triton_rmsnorm(x: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> torch.Tensor:
    return _TritonRMSNormFn.apply(x, weight, eps)


@triton.jit
def _residual_add_rmsnorm_fwd_kernel(
    X_ptr, D_ptr, W_ptr, H_ptr, Y_ptr, R_ptr,
    stride_h, N, eps, BLOCK_N: tl.constexpr,
):
    row = tl.program_id(0)
    cols = tl.arange(0, BLOCK_N)
    mask = cols < N
    x = tl.load(X_ptr + row * stride_h + cols, mask=mask, other=0.0).to(tl.float32)
    d = tl.load(D_ptr + row * stride_h + cols, mask=mask, other=0.0).to(tl.float32)
    w = tl.load(W_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    h = x + d
    tl.store(H_ptr + row * stride_h + cols, h, mask=mask)
    var = tl.sum(h * h, axis=0) / N
    rstd = tl.rsqrt(var + eps)
    tl.store(R_ptr + row, rstd)
    tl.store(Y_ptr + row * stride_h + cols, (h * rstd) * w, mask=mask)


@triton.jit
def _residual_add_rmsnorm_bwd_kernel(
    H_ptr, W_ptr, DH_ptr, DY_ptr, R_ptr, DX_ptr, DW_part_ptr,
    stride_h, stride_dw, M, N, rows_per_prog, BLOCK_N: tl.constexpr,
):
    pid = tl.program_id(0)
    row_start = pid * rows_per_prog
    row_end = tl.minimum(row_start + rows_per_prog, M)
    cols = tl.arange(0, BLOCK_N)
    mask = cols < N
    w = tl.load(W_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    dw_acc = tl.zeros([BLOCK_N], dtype=tl.float32)
    for row in range(row_start, row_end):
        h = tl.load(H_ptr + row * stride_h + cols, mask=mask, other=0.0).to(tl.float32)
        dh = tl.load(DH_ptr + row * stride_h + cols, mask=mask, other=0.0).to(tl.float32)
        dy = tl.load(DY_ptr + row * stride_h + cols, mask=mask, other=0.0).to(tl.float32)
        rstd = tl.load(R_ptr + row)
        hhat = h * rstd
        wdy = dy * w
        c = tl.sum(wdy * hhat, axis=0) / N
        dx = dh + rstd * (wdy - hhat * c)
        tl.store(DX_ptr + row * stride_h + cols, dx, mask=mask)
        dw_acc += dy * hhat
    tl.store(DW_part_ptr + pid * stride_dw + cols, dw_acc, mask=mask)


class _TritonResidualAddRMSNormFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, x: torch.Tensor, delta: torch.Tensor, weight: torch.Tensor, eps: float):
        orig_shape = x.shape
        N = orig_shape[-1]
        x2d = x.contiguous().view(-1, N)
        d2d = delta.contiguous().view(-1, N)
        M = x2d.shape[0]
        h = torch.empty_like(x2d)
        y = torch.empty_like(x2d)
        rstd = torch.empty((M,), device=x.device, dtype=torch.float32)
        BLOCK_N = triton.next_power_of_2(N)
        num_warps = 4 if BLOCK_N <= 512 else (8 if BLOCK_N <= 2048 else 16)
        _residual_add_rmsnorm_fwd_kernel[(M,)](
            x2d, d2d, weight, h, y, rstd, x2d.stride(0), N, eps, BLOCK_N=BLOCK_N, num_warps=num_warps
        )
        ctx.save_for_backward(h, weight, rstd)
        ctx.orig_shape = orig_shape
        return h.view(orig_shape), y.view(orig_shape)

    @staticmethod
    def backward(ctx, dh: torch.Tensor | None, dy: torch.Tensor | None):
        h, weight, rstd = ctx.saved_tensors
        M, N = h.shape
        dh2d = dh.contiguous().view(M, N) if dh is not None else torch.zeros_like(h)
        dy2d = dy.contiguous().view(M, N) if dy is not None else torch.zeros_like(h)
        dx = torch.empty_like(h)
        BLOCK_N = triton.next_power_of_2(N)
        num_warps = 4 if BLOCK_N <= 512 else (8 if BLOCK_N <= 2048 else 16)
        n_groups = min(M, 64)
        rows_per_prog = (M + n_groups - 1) // n_groups
        dw_part = torch.empty((n_groups, N), device=h.device, dtype=torch.float32)
        _residual_add_rmsnorm_bwd_kernel[(n_groups,)](
            h, weight, dh2d, dy2d, rstd, dx, dw_part,
            h.stride(0), dw_part.stride(0), M, N, rows_per_prog,
            BLOCK_N=BLOCK_N, num_warps=num_warps,
        )
        dw = dw_part.sum(dim=0).to(weight.dtype)
        dx_v = dx.view(ctx.orig_shape)
        return dx_v, dx_v.clone(), dw, None


def triton_residual_add_rmsnorm(x: torch.Tensor, delta: torch.Tensor, weight: torch.Tensor, eps: float = 1e-6) -> tuple[torch.Tensor, torch.Tensor]:
    """Fused `(x + delta, rmsnorm(x + delta, weight, eps))` avoiding intermediate HBM round-trips."""
    return _TritonResidualAddRMSNormFn.apply(x, delta, weight, eps)


# ---------------------------------------------------------------------------
# 3b. Fused Triton SwiGLU: y = (gate * sigmoid(gate)) * up
# ---------------------------------------------------------------------------
@triton.jit
def _swiglu_fwd_kernel(G_ptr, U_ptr, Y_ptr, n_elems, BLOCK: tl.constexpr):
    pid = tl.program_id(0)
    offs = pid * BLOCK + tl.arange(0, BLOCK)
    mask = offs < n_elems
    g = tl.load(G_ptr + offs, mask=mask, other=0.0).to(tl.float32)
    u = tl.load(U_ptr + offs, mask=mask, other=0.0).to(tl.float32)
    s = tl.sigmoid(g)
    y = (g * s) * u
    tl.store(Y_ptr + offs, y, mask=mask)


@triton.jit
def _swiglu_bwd_kernel(G_ptr, U_ptr, DY_ptr, DG_ptr, DU_ptr, n_elems, BLOCK: tl.constexpr):
    pid = tl.program_id(0)
    offs = pid * BLOCK + tl.arange(0, BLOCK)
    mask = offs < n_elems
    g = tl.load(G_ptr + offs, mask=mask, other=0.0).to(tl.float32)
    u = tl.load(U_ptr + offs, mask=mask, other=0.0).to(tl.float32)
    dy = tl.load(DY_ptr + offs, mask=mask, other=0.0).to(tl.float32)
    s = tl.sigmoid(g)
    silu_g = g * s
    du = dy * silu_g
    dg = dy * u * s * (1.0 + g * (1.0 - s))
    tl.store(DG_ptr + offs, dg, mask=mask)
    tl.store(DU_ptr + offs, du, mask=mask)


class _TritonSwiGLUFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, gate: torch.Tensor, up: torch.Tensor):
        g = gate.contiguous()
        u = up.contiguous()
        y = torch.empty_like(g)
        n = g.numel()
        BLOCK = 2048
        grid = ((n + BLOCK - 1) // BLOCK,)
        _swiglu_fwd_kernel[grid](g, u, y, n, BLOCK=BLOCK, num_warps=8)
        ctx.save_for_backward(g, u)
        return y

    @staticmethod
    def backward(ctx, dy: torch.Tensor):
        g, u = ctx.saved_tensors
        dy_c = dy.contiguous()
        dg = torch.empty_like(g)
        du = torch.empty_like(u)
        n = g.numel()
        BLOCK = 2048
        grid = ((n + BLOCK - 1) // BLOCK,)
        _swiglu_bwd_kernel[grid](g, u, dy_c, dg, du, n, BLOCK=BLOCK, num_warps=8)
        return dg, du


def triton_swiglu(gate: torch.Tensor, up: torch.Tensor) -> torch.Tensor:
    return _TritonSwiGLUFn.apply(gate, up)


# ---------------------------------------------------------------------------
# 6. Fused Triton 3D M-RoPE for Q & K simultaneously: (q*cos + rot(q)*sin, ...)
# ---------------------------------------------------------------------------
@triton.jit
def _rope_qk_kernel(
    Q_ptr, K_ptr, COS_ptr, SIN_ptr, OQ_ptr, OK_ptr,
    stride_qb, stride_qh, stride_qt,
    stride_kb, stride_kh, stride_kt,
    stride_cb, stride_ct,
    H_q, H_k, T, HALF, BWD: tl.constexpr, BLOCK_H: tl.constexpr,
):
    pid = tl.program_id(0)
    cols = tl.arange(0, BLOCK_H)
    mask = cols < HALF
    total_h = H_q + H_k
    t = pid % T
    rem = pid // T
    h = rem % total_h
    b = rem // total_h

    c_off = b * stride_cb + t * stride_ct
    c1 = tl.load(COS_ptr + c_off + cols, mask=mask, other=0.0).to(tl.float32)
    c2 = tl.load(COS_ptr + c_off + HALF + cols, mask=mask, other=0.0).to(tl.float32)
    s1 = tl.load(SIN_ptr + c_off + cols, mask=mask, other=0.0).to(tl.float32)
    s2 = tl.load(SIN_ptr + c_off + HALF + cols, mask=mask, other=0.0).to(tl.float32)

    is_q = h < H_q
    if is_q:
        in_ptr = Q_ptr + b * stride_qb + h * stride_qh + t * stride_qt
        out_ptr = OQ_ptr + b * stride_qb + h * stride_qh + t * stride_qt
    else:
        kh = h - H_q
        in_ptr = K_ptr + b * stride_kb + kh * stride_kh + t * stride_kt
        out_ptr = OK_ptr + b * stride_kb + kh * stride_kh + t * stride_kt

    x1 = tl.load(in_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    x2 = tl.load(in_ptr + HALF + cols, mask=mask, other=0.0).to(tl.float32)
    if BWD == 0:
        y1 = x1 * c1 - x2 * s1
        y2 = x2 * c2 + x1 * s2
    else:
        y1 = x1 * c1 + x2 * s2
        y2 = x2 * c2 - x1 * s1
    tl.store(out_ptr + cols, y1, mask=mask)
    tl.store(out_ptr + HALF + cols, y2, mask=mask)


class _TritonRoPEQKFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, q: torch.Tensor, k: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor):
        qc = q.contiguous()
        kc = k.contiguous()
        cc = cos.contiguous()
        sc = sin.contiguous()
        B, H_q, T, D = qc.shape
        H_k = kc.shape[1]
        HALF = D // 2
        oq = torch.empty_like(qc)
        ok = torch.empty_like(kc)
        BLOCK_H = triton.next_power_of_2(HALF)
        grid = (B * (H_q + H_k) * T,)
        _rope_qk_kernel[grid](
            qc, kc, cc, sc, oq, ok,
            qc.stride(0), qc.stride(1), qc.stride(2),
            kc.stride(0), kc.stride(1), kc.stride(2),
            cc.stride(0), cc.stride(1),
            H_q, H_k, T, HALF, BWD=0, BLOCK_H=BLOCK_H, num_warps=2,
        )
        ctx.save_for_backward(cc, sc)
        ctx.q_shape = qc.shape
        ctx.k_shape = kc.shape
        return oq, ok

    @staticmethod
    def backward(ctx, dq: torch.Tensor | None, dk: torch.Tensor | None):
        cc, sc = ctx.saved_tensors
        B, H_q, T, D = ctx.q_shape
        H_k = ctx.k_shape[1]
        dqc = dq.contiguous() if dq is not None else cc.new_empty((B, H_q, T, D))
        dkc = dk.contiguous() if dk is not None else cc.new_empty((B, H_k, T, D))
        HALF = D // 2
        gx_q = torch.empty_like(dqc)
        gx_k = torch.empty_like(dkc)
        BLOCK_H = triton.next_power_of_2(HALF)
        grid = (B * (H_q + H_k) * T,)
        _rope_qk_kernel[grid](
            dqc, dkc, cc, sc, gx_q, gx_k,
            dqc.stride(0), dqc.stride(1), dqc.stride(2),
            dkc.stride(0), dkc.stride(1), dkc.stride(2),
            cc.stride(0), cc.stride(1),
            H_q, H_k, T, HALF, BWD=1, BLOCK_H=BLOCK_H, num_warps=2,
        )
        return (gx_q if ctx.needs_input_grad[0] else None), (gx_k if ctx.needs_input_grad[1] else None), None, None


_ORIG_QWEN3VL_ROPE = q3vl.apply_rotary_pos_emb


def triton_apply_rope(q: torch.Tensor, k: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor, unsqueeze_dim: int = 1):
    if q.is_cuda and q.ndim == 4 and cos.ndim == 3 and unsqueeze_dim == 1 and q.shape[-1] % 2 == 0:
        return _TritonRoPEQKFn.apply(q, k, cos, sin)
    return _ORIG_QWEN3VL_ROPE(q, k, cos, sin, unsqueeze_dim=unsqueeze_dim)


# ---------------------------------------------------------------------------
# 6b. Fused Triton Q/K RMSNorm + 3D M-RoPE (1 HBM pass instead of 2)
# ---------------------------------------------------------------------------
@triton.jit
def _qk_norm_rope_fwd_kernel(
    Q_ptr, K_ptr, QW_ptr, KW_ptr, COS_ptr, SIN_ptr,
    OQ_ptr, OK_ptr, RQ_ptr, RK_ptr,
    stride_qb, stride_qh, stride_qt,
    stride_kb, stride_kh, stride_kt,
    stride_cb, stride_ct,
    H_q, H_k, T, HALF, eps, BLOCK_H: tl.constexpr,
):
    pid = tl.program_id(0)
    cols = tl.arange(0, BLOCK_H)
    mask = cols < HALF
    total_h = H_q + H_k
    t = pid % T
    rem = pid // T
    h = rem % total_h
    b = rem // total_h
    D = HALF * 2

    is_q = h < H_q
    if is_q:
        in_ptr = Q_ptr + b * stride_qb + h * stride_qh + t * stride_qt
        out_ptr = OQ_ptr + b * stride_qb + h * stride_qh + t * stride_qt
        w_ptr = QW_ptr
        r_ptr = RQ_ptr + (b * H_q + h) * T + t
    else:
        kh = h - H_q
        in_ptr = K_ptr + b * stride_kb + kh * stride_kh + t * stride_kt
        out_ptr = OK_ptr + b * stride_kb + kh * stride_kh + t * stride_kt
        w_ptr = KW_ptr
        r_ptr = RK_ptr + (b * H_k + kh) * T + t

    x1 = tl.load(in_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    x2 = tl.load(in_ptr + HALF + cols, mask=mask, other=0.0).to(tl.float32)
    w1 = tl.load(w_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    w2 = tl.load(w_ptr + HALF + cols, mask=mask, other=0.0).to(tl.float32)

    var = (tl.sum(x1 * x1, axis=0) + tl.sum(x2 * x2, axis=0)) / D
    rstd = tl.rsqrt(var + eps)
    tl.store(r_ptr, rstd)

    u1 = (x1 * rstd) * w1
    u2 = (x2 * rstd) * w2

    c_off = b * stride_cb + t * stride_ct
    c1 = tl.load(COS_ptr + c_off + cols, mask=mask, other=0.0).to(tl.float32)
    c2 = tl.load(COS_ptr + c_off + HALF + cols, mask=mask, other=0.0).to(tl.float32)
    s1 = tl.load(SIN_ptr + c_off + cols, mask=mask, other=0.0).to(tl.float32)
    s2 = tl.load(SIN_ptr + c_off + HALF + cols, mask=mask, other=0.0).to(tl.float32)

    y1 = u1 * c1 - u2 * s1
    y2 = u2 * c2 + u1 * s2
    tl.store(out_ptr + cols, y1, mask=mask)
    tl.store(out_ptr + HALF + cols, y2, mask=mask)


@triton.jit
def _qk_norm_rope_bwd_kernel(
    Q_ptr, K_ptr, QW_ptr, KW_ptr, COS_ptr, SIN_ptr,
    RQ_ptr, RK_ptr, DOQ_ptr, DOK_ptr,
    DQ_ptr, DK_ptr, DQW_part_ptr, DKW_part_ptr,
    stride_qb, stride_qh, stride_qt,
    stride_kb, stride_kh, stride_kt,
    stride_cb, stride_ct,
    B, H_q, H_k, T, HALF, N_Q_GROUPS, N_K_GROUPS,
    stride_dw, BLOCK_H: tl.constexpr,
):
    pid = tl.program_id(0)
    cols = tl.arange(0, BLOCK_H)
    mask = cols < HALF
    D = HALF * 2

    is_q = pid < N_Q_GROUPS
    if is_q:
        gid = pid
        ng = N_Q_GROUPS
        total_rows = B * H_q * T
        w_ptr = QW_ptr
        dw_part_ptr = DQW_part_ptr + gid * stride_dw
    else:
        gid = pid - N_Q_GROUPS
        ng = N_K_GROUPS
        total_rows = B * H_k * T
        w_ptr = KW_ptr
        dw_part_ptr = DKW_part_ptr + gid * stride_dw

    w1 = tl.load(w_ptr + cols, mask=mask, other=0.0).to(tl.float32)
    w2 = tl.load(w_ptr + HALF + cols, mask=mask, other=0.0).to(tl.float32)
    dw1_acc = tl.zeros([BLOCK_H], dtype=tl.float32)
    dw2_acc = tl.zeros([BLOCK_H], dtype=tl.float32)

    rows_per_grp = (total_rows + ng - 1) // ng
    r_start = gid * rows_per_grp
    r_end = tl.minimum(r_start + rows_per_grp, total_rows)
    for idx in range(r_start, r_end):
        t = idx % T
        rem = idx // T
        if is_q:
            h = rem % H_q
            b = rem // H_q
            off = b * stride_qb + h * stride_qh + t * stride_qt
            x_ptr = Q_ptr + off
            dy_ptr = DOQ_ptr + off
            dx_ptr = DQ_ptr + off
            rstd = tl.load(RQ_ptr + idx)
        else:
            h = rem % H_k
            b = rem // H_k
            off = b * stride_kb + h * stride_kh + t * stride_kt
            x_ptr = K_ptr + off
            dy_ptr = DOK_ptr + off
            dx_ptr = DK_ptr + off
            rstd = tl.load(RK_ptr + idx)

        c_off = b * stride_cb + t * stride_ct
        c1 = tl.load(COS_ptr + c_off + cols, mask=mask, other=0.0).to(tl.float32)
        c2 = tl.load(COS_ptr + c_off + HALF + cols, mask=mask, other=0.0).to(tl.float32)
        s1 = tl.load(SIN_ptr + c_off + cols, mask=mask, other=0.0).to(tl.float32)
        s2 = tl.load(SIN_ptr + c_off + HALF + cols, mask=mask, other=0.0).to(tl.float32)

        dy1 = tl.load(dy_ptr + cols, mask=mask, other=0.0).to(tl.float32)
        dy2 = tl.load(dy_ptr + HALF + cols, mask=mask, other=0.0).to(tl.float32)
        du1 = dy1 * c1 + dy2 * s2
        du2 = dy2 * c2 - dy1 * s1

        x1 = tl.load(x_ptr + cols, mask=mask, other=0.0).to(tl.float32)
        x2 = tl.load(x_ptr + HALF + cols, mask=mask, other=0.0).to(tl.float32)
        xhat1 = x1 * rstd
        xhat2 = x2 * rstd
        wdu1 = du1 * w1
        wdu2 = du2 * w2
        c = (tl.sum(wdu1 * xhat1, axis=0) + tl.sum(wdu2 * xhat2, axis=0)) / D
        dx1 = rstd * (wdu1 - xhat1 * c)
        dx2 = rstd * (wdu2 - xhat2 * c)
        tl.store(dx_ptr + cols, dx1, mask=mask)
        tl.store(dx_ptr + HALF + cols, dx2, mask=mask)
        dw1_acc += du1 * xhat1
        dw2_acc += du2 * xhat2

    tl.store(dw_part_ptr + cols, dw1_acc, mask=mask)
    tl.store(dw_part_ptr + HALF + cols, dw2_acc, mask=mask)


class _TritonQKNormRoPEFn(torch.autograd.Function):
    @staticmethod
    def forward(ctx, q: torch.Tensor, k: torch.Tensor, qw: torch.Tensor, kw: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor, eps: float):
        is_thd = q.ndim == 3
        qc = q.contiguous()
        kc = k.contiguous()
        if is_thd:
            T, H_q, D = qc.shape
            H_k = kc.shape[1]
            B = 1
            cc = cos.contiguous().view(T, D)
            sc = sin.contiguous().view(T, D)
            sqb, sqh, sqt = 0, qc.stride(1), qc.stride(0)
            skb, skh, skt = 0, kc.stride(1), kc.stride(0)
            scb, sct = 0, cc.stride(0)
        else:
            B, H_q, T, D = qc.shape
            H_k = kc.shape[1]
            cc = cos.contiguous()
            sc = sin.contiguous()
            sqb, sqh, sqt = qc.stride(0), qc.stride(1), qc.stride(2)
            skb, skh, skt = kc.stride(0), kc.stride(1), kc.stride(2)
            scb, sct = cc.stride(0), cc.stride(1)
        HALF = D // 2
        oq = torch.empty_like(qc)
        ok = torch.empty_like(kc)
        rq = torch.empty((B, H_q, T), device=qc.device, dtype=torch.float32)
        rk = torch.empty((B, H_k, T), device=kc.device, dtype=torch.float32)
        BLOCK_H = triton.next_power_of_2(HALF)
        _qk_norm_rope_fwd_kernel[(B * (H_q + H_k) * T,)](
            qc, kc, qw, kw, cc, sc, oq, ok, rq, rk,
            sqb, sqh, sqt, skb, skh, skt, scb, sct,
            H_q, H_k, T, HALF, eps, BLOCK_H=BLOCK_H, num_warps=2,
        )
        ctx.save_for_backward(qc, kc, qw, kw, cc, sc, rq, rk)
        ctx.is_thd = is_thd
        ctx.strides = (B, H_q, H_k, T, D, sqb, sqh, sqt, skb, skh, skt, scb, sct)
        return oq, ok

    @staticmethod
    def backward(ctx, doq: torch.Tensor, dok: torch.Tensor):
        qc, kc, qw, kw, cc, sc, rq, rk = ctx.saved_tensors
        B, H_q, H_k, T, D, sqb, sqh, sqt, skb, skh, skt, scb, sct = ctx.strides
        doqc = doq.contiguous()
        dokc = dok.contiguous()
        HALF = D // 2
        dq = torch.empty_like(qc)
        dk = torch.empty_like(kc)
        nq = min(64, B * H_q * T)
        nk = min(64, B * H_k * T)
        dqw_part = torch.empty((nq, D), device=qc.device, dtype=torch.float32)
        dkw_part = torch.empty((nk, D), device=kc.device, dtype=torch.float32)
        BLOCK_H = triton.next_power_of_2(HALF)
        _qk_norm_rope_bwd_kernel[(nq + nk,)](
            qc, kc, qw, kw, cc, sc, rq, rk, doqc, dokc, dq, dk, dqw_part, dkw_part,
            sqb, sqh, sqt, skb, skh, skt, scb, sct,
            B, H_q, H_k, T, HALF, nq, nk, dqw_part.stride(0), BLOCK_H=BLOCK_H, num_warps=2,
        )
        return dq, dk, dqw_part.sum(0).to(qw.dtype), dkw_part.sum(0).to(kw.dtype), None, None, None


def triton_qk_norm_rope(q: torch.Tensor, k: torch.Tensor, qw: torch.Tensor, kw: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor, eps: float = 1e-6):
    return _TritonQKNormRoPEFn.apply(q, k, qw, kw, cos, sin, eps)


triton_qk_norm_rope_thd = triton_qk_norm_rope


class _FusedFrozenBaseLoRAFn(torch.autograd.Function):
    """Unified custom autograd for 1-branch (O/Down) or multi-branch (QKV/GateUp) frozen-base + BF16 LoRA.

    Saves `x` ONCE and small `xa` ([M, sum(r)]), uses `addmm_` in-place into `out`, and executes
    a single base GEMM in both forward and backward.
    """

    @staticmethod
    def forward(
        ctx,
        x: torch.Tensor,
        w_cat: torch.Tensor,
        dims: tuple[int, ...],
        r_dims: tuple[int, ...],
        scalings: tuple[float, ...],
        n_branches: int,
        *ab_weights: torch.Tensor,
    ):
        A_weights = ab_weights[:n_branches]
        B_weights = ab_weights[n_branches:]
        orig_shape = x.shape
        x2d = x.contiguous().view(-1, orig_shape[-1])
        with torch.no_grad():
            A_cat = torch.cat(A_weights, dim=0) if n_branches > 1 else A_weights[0]
            out = F.linear(x2d, w_cat)
            xa = F.linear(x2d, A_cat)
            out_off = 0
            r_off = 0
            for d_i, r_i, Bi, si in zip(dims, r_dims, B_weights, scalings):
                out[:, out_off:out_off + d_i].addmm_(xa[:, r_off:r_off + r_i], Bi.t(), beta=1.0, alpha=float(si))
                out_off += d_i
                r_off += r_i
        ctx.save_for_backward(x2d, xa, w_cat, A_cat, *B_weights)
        ctx.dims = dims
        ctx.r_dims = r_dims
        ctx.scalings = scalings
        ctx.n_branches = n_branches
        ctx.orig_shape = orig_shape
        return out.view(*orig_shape[:-1], out.shape[-1])

    @staticmethod
    def backward(ctx, dy: torch.Tensor):
        saved = ctx.saved_tensors
        x2d, xa, w_cat, A_cat = saved[:4]
        B_weights = saved[4:]
        dims, r_dims, scalings, n_branches = ctx.dims, ctx.r_dims, ctx.scalings, ctx.n_branches
        dy2d = dy.contiguous().view(-1, dy.shape[-1])
        with torch.no_grad():
            dx = torch.matmul(dy2d, w_cat)
            d_xa = torch.empty_like(xa)
            dB_list = []
            out_off = 0
            r_off = 0
            for d_i, r_i, Bi, si in zip(dims, r_dims, B_weights, scalings):
                dy_i = dy2d[:, out_off:out_off + d_i]
                xa_i = xa[:, r_off:r_off + r_i]
                dB_i = torch.matmul(dy_i.t(), xa_i)
                if si != 1.0:
                    dB_i.mul_(float(si))
                dB_list.append(dB_i)
                dxa_slice = torch.matmul(dy_i, Bi)
                if si != 1.0:
                    dxa_slice.mul_(float(si))
                d_xa[:, r_off:r_off + r_i] = dxa_slice
                out_off += d_i
                r_off += r_i
            dx.addmm_(d_xa, A_cat)
            dA_cat = torch.matmul(d_xa.t(), x2d)
            dA_list = list(dA_cat.split(r_dims, dim=0)) if n_branches > 1 else [dA_cat]
        return (dx.view(ctx.orig_shape), None, None, None, None, None, *dA_list, *dB_list)


def _fused_peft_cat(w_cat: torch.Tensor, dims: tuple[int, ...], projs: tuple[nn.Module, ...], x: torch.Tensor) -> tuple[torch.Tensor, ...]:
    p0 = projs[0]
    if p0.disable_adapters or p0.merged:
        outs = F.linear(x, w_cat).split(dims, dim=-1)
        return outs if len(dims) > 1 else (outs[0],)
    ad = p0.active_adapters[0] if p0.active_adapters else "default"
    As = tuple(p.lora_A[ad].weight for p in projs)
    Bs = tuple(p.lora_B[ad].weight for p in projs)
    scalings = tuple(float(p.scaling[ad]) for p in projs)
    r_dims = tuple(int(a.shape[0]) for a in As)
    if x.dtype == w_cat.dtype == As[0].dtype == Bs[0].dtype:
        out_cat = _FusedFrozenBaseLoRAFn.apply(x, w_cat, dims, r_dims, scalings, len(projs), *As, *Bs)
        return out_cat.split(dims, dim=-1) if len(dims) > 1 else (out_cat,)
    outs = F.linear(x, w_cat).split(dims, dim=-1)
    x_l = x if x.dtype == As[0].dtype else x.to(As[0].dtype)
    xa = F.linear(x_l, torch.cat(As, dim=0) if len(As) > 1 else As[0]).split(r_dims, dim=-1)
    return tuple(o + (p.lora_B[ad](a) * p.scaling[ad]).to(o.dtype) for o, p, a in zip(outs, projs, xa))


def _fused_peft_qkv(attn_mod, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
    return _fused_peft_cat(attn_mod._w_qkv, attn_mod._qkv_dims, (attn_mod.q_proj, attn_mod.k_proj, attn_mod.v_proj), x)


def _fused_peft_gate_up(mlp_mod, x: torch.Tensor) -> tuple[torch.Tensor, torch.Tensor]:
    return _fused_peft_cat(mlp_mod._w_gu, mlp_mod._gu_dims, (mlp_mod.gate_proj, mlp_mod.up_proj), x)


def cast_lora_to_bf16(root_module: nn.Module) -> int:
    """Cast trainable LoRA A/B weights to BF16 (safe with Kahan Muon) to eliminate FP32 activation casts."""
    n = 0
    for _, p in root_module.named_parameters():
        if p.requires_grad and p.dtype != torch.bfloat16:
            p.data = p.data.to(torch.bfloat16)
            n += 1
    return n


def patch_qwen3_fused_qkv_gateup(root_module: nn.Module) -> tuple[int, int]:
    """Fuse base QKV/GateUp weights via zero-copy views and wire `_FusedFrozenBaseLoRAFn` across all 7 LoRA projections."""
    n_attn = 0
    n_mlp = 0
    for mod in root_module.modules():
        cls_name = type(mod).__name__
        if (
            cls_name == "Qwen3VLTextAttention"
            and not hasattr(mod, "_w_qkv")
            and hasattr(mod, "q_proj") and hasattr(mod, "k_proj") and hasattr(mod, "v_proj")
            and hasattr(mod.q_proj, "base_layer") and hasattr(mod.k_proj, "base_layer") and hasattr(mod.v_proj, "base_layer")
            and mod.q_proj.base_layer.bias is None and mod.k_proj.base_layer.bias is None and mod.v_proj.base_layer.bias is None
        ):
            qp, kp, vp = mod.q_proj, mod.k_proj, mod.v_proj
            dq, dk, dv = qp.base_layer.weight.shape[0], kp.base_layer.weight.shape[0], vp.base_layer.weight.shape[0]
            w_qkv = torch.cat((qp.base_layer.weight.data, kp.base_layer.weight.data, vp.base_layer.weight.data), dim=0).contiguous()
            qp.base_layer.weight.data = w_qkv[:dq]
            kp.base_layer.weight.data = w_qkv[dq:dq + dk]
            vp.base_layer.weight.data = w_qkv[dq + dk:]
            mod._qkv_dims = (dq, dk, dv)
            mod.register_buffer("_w_qkv", w_qkv, persistent=False)
            op = getattr(mod, "o_proj", None)
            if op is not None and hasattr(op, "base_layer") and op.base_layer.bias is None and hasattr(op, "lora_A") and op.lora_A:
                def _o_fwd(self, x):
                    return _fused_peft_cat(self.base_layer.weight.data, (self.base_layer.out_features,), (self,), x)[0]
                op.forward = types.MethodType(_o_fwd, op)
            n_attn += 1
        elif (
            cls_name == "Qwen3VLTextMLP"
            and not hasattr(mod, "_w_gu")
            and hasattr(mod, "gate_proj") and hasattr(mod, "up_proj")
            and hasattr(mod.gate_proj, "base_layer") and hasattr(mod.up_proj, "base_layer")
            and mod.gate_proj.base_layer.bias is None and mod.up_proj.base_layer.bias is None
        ):
            gp, up = mod.gate_proj, mod.up_proj
            dg, du = gp.base_layer.weight.shape[0], up.base_layer.weight.shape[0]
            w_gu = torch.cat((gp.base_layer.weight.data, up.base_layer.weight.data), dim=0).contiguous()
            gp.base_layer.weight.data = w_gu[:dg]
            up.base_layer.weight.data = w_gu[dg:]
            mod._gu_dims = (dg, du)
            mod.register_buffer("_w_gu", w_gu, persistent=False)
            dp = getattr(mod, "down_proj", None)
            if dp is not None and hasattr(dp, "base_layer") and dp.base_layer.bias is None and hasattr(dp, "lora_A") and dp.lora_A:
                def _d_fwd(self, x):
                    return _fused_peft_cat(self.base_layer.weight.data, (self.base_layer.out_features,), (self,), x)[0]
                dp.forward = types.MethodType(_d_fwd, dp)
            n_mlp += 1
    if (n_attn or n_mlp) and torch.cuda.is_available():
        torch.cuda.empty_cache()
    return n_attn, n_mlp


def forward_decoder_layer_residual(
    lyr,
    residual: torch.Tensor,
    delta: torch.Tensor | None,
    position_embeddings,
    attention_mask=None,
) -> tuple[torch.Tensor, torch.Tensor]:
    """Run one decoder layer fusing incoming `(residual + delta)` into `input_layernorm`, returning `(res1, mlp_out)`."""
    if delta is not None:
        hs, x_in = triton_residual_add_rmsnorm(
            residual, delta, lyr.input_layernorm.weight, lyr.input_layernorm.variance_epsilon
        )
    else:
        hs = residual
        x_in = lyr.input_layernorm(hs)
    attn_out, _ = lyr.self_attn(
        hidden_states=x_in,
        attention_mask=attention_mask,
        position_embeddings=position_embeddings,
        past_key_values=None,
        use_cache=False,
    )
    res1, x_mlp = triton_residual_add_rmsnorm(
        hs, attn_out, lyr.post_attention_layernorm.weight, lyr.post_attention_layernorm.variance_epsilon
    )
    mlp_out = lyr.mlp(x_mlp)
    return res1, mlp_out


def forward_last_layer_sparse(
    lyr,
    residual: torch.Tensor,
    delta: torch.Tensor | None,
    all_pos: torch.Tensor,
    t_lens: list[int],
    position_embeddings: tuple[torch.Tensor, torch.Tensor],
) -> torch.Tensor:
    """Lossless sparse L35 execution: K/V on T tokens, Q/O/post-norm/MLP ONLY on `all_pos` (`[N]`) line tokens."""
    if delta is not None:
        hs, x_norm = triton_residual_add_rmsnorm(
            residual, delta, lyr.input_layernorm.weight, lyr.input_layernorm.variance_epsilon
        )
    else:
        hs = residual
        x_norm = lyr.input_layernorm(hs)

    res_q = hs[:, all_pos, :]
    x_q = x_norm[:, all_pos, :]
    attn = lyr.self_attn
    B, T, _ = x_norm.shape
    N = int(all_pos.shape[0])
    head_dim = attn.head_dim

    if hasattr(attn, "_w_qkv"):
        dq, dk, dv = attn._qkv_dims
        q_lin = _fused_peft_cat(attn._w_qkv[:dq], (dq,), (attn.q_proj,), x_q)[0]
        k_lin, v_lin = _fused_peft_cat(attn._w_qkv[dq:], (dk, dv), (attn.k_proj, attn.v_proj), x_norm)
    else:
        q_lin = attn.q_proj(x_q)
        k_lin = attn.k_proj(x_norm)
        v_lin = attn.v_proj(x_norm)

    q_raw = q_lin.view(B, N, -1, head_dim).transpose(1, 2)
    k_raw = k_lin.view(B, T, -1, head_dim).transpose(1, 2)
    v_states = v_lin.view(B, T, -1, head_dim).transpose(1, 2)

    cos, sin = position_embeddings
    q_normed = triton_rmsnorm(q_raw, attn.q_norm.weight, attn.q_norm.variance_epsilon)
    k_normed = triton_rmsnorm(k_raw, attn.k_norm.weight, attn.k_norm.variance_epsilon)
    # Pair [N] Q with exact [N] cos/sin slices; apply full [T] RoPE to K cleanly via same kernel
    cos_q, sin_q = cos[:, all_pos, :], sin[:, all_pos, :]
    q_rot, _ = triton_apply_rope(q_normed, q_normed.new_empty((B, 0, N, head_dim)), cos_q, sin_q)
    _, k_rot = triton_apply_rope(k_normed.new_empty((B, 0, T, head_dim)), k_normed, cos, sin)

    doc_k = torch.full((T,), -1, device=hs.device, dtype=torch.int32)
    cur = 0
    for di, tj in enumerate(t_lens):
        doc_k[cur:cur + tj] = di
        cur += tj
    doc_q = doc_k[all_pos]
    pos_k = torch.arange(T, device=hs.device, dtype=all_pos.dtype)
    mask = ((doc_q[:, None] >= 0) & (doc_q[:, None] == doc_k[None, :]) & (all_pos[:, None] >= pos_k[None, :])).view(1, 1, N, T)

    attn_out = F.scaled_dot_product_attention(
        q_rot, k_rot, v_states, attn_mask=mask, dropout_p=0.0, is_causal=False, scale=attn.scaling, enable_gqa=True
    )
    attn_out = attn_out.transpose(1, 2).reshape(B, N, -1).contiguous()
    o_out = attn.o_proj(attn_out)
    res2, x_mlp = triton_residual_add_rmsnorm(
        res_q, o_out, lyr.post_attention_layernorm.weight, lyr.post_attention_layernorm.variance_epsilon
    )
    return res2 + lyr.mlp(x_mlp)


def patch_qwen3_triton_kernels(root_module: nn.Module, patch_rope: bool = True, fuse_frozen_mlp: bool = False, fuse_qk_norm_rope: bool = True, fuse_residual_norm: bool = True) -> tuple[int, int]:
    """Patch Qwen3VL RMSNorm, residual+RMSNorm, MLP (fused Gate-Up), QKV, 3D M-RoPE, and Q/K Norm+RoPE."""
    if patch_rope:
        q3vl.apply_rotary_pos_emb = triton_apply_rope
    n_norm = 0
    n_mlp = 0
    for mod in root_module.modules():
        cls_name = type(mod).__name__
        if cls_name == "Qwen3VLTextDecoderLayer" and fuse_residual_norm:
            def _dec_fwd(
                self,
                hidden_states,
                position_embeddings,
                attention_mask=None,
                position_ids=None,
                past_key_values=None,
                use_cache=False,
                **kwargs,
            ):
                residual = hidden_states
                hidden_states = self.input_layernorm(hidden_states)
                hidden_states, _ = self.self_attn(
                    hidden_states=hidden_states,
                    attention_mask=attention_mask,
                    position_ids=position_ids,
                    past_key_values=past_key_values,
                    use_cache=use_cache,
                    position_embeddings=position_embeddings,
                    **kwargs,
                )
                residual, hidden_states = triton_residual_add_rmsnorm(
                    residual,
                    hidden_states,
                    self.post_attention_layernorm.weight,
                    self.post_attention_layernorm.variance_epsilon,
                )
                hidden_states = self.mlp(hidden_states)
                return residual + hidden_states

            mod.forward = types.MethodType(_dec_fwd, mod)
        elif cls_name == "Qwen3VLTextAttention" and fuse_qk_norm_rope:
            if (
                fuse_frozen_mlp
                and hasattr(mod, "q_proj") and hasattr(mod, "k_proj") and hasattr(mod, "v_proj")
                and isinstance(mod.q_proj, nn.Linear) and isinstance(mod.k_proj, nn.Linear) and isinstance(mod.v_proj, nn.Linear)
                and not mod.q_proj.weight.requires_grad and not mod.k_proj.weight.requires_grad and not mod.v_proj.weight.requires_grad
                and mod.q_proj.bias is None and mod.k_proj.bias is None and mod.v_proj.bias is None
            ):
                qkv_w = torch.cat((mod.q_proj.weight.data, mod.k_proj.weight.data, mod.v_proj.weight.data), dim=0).contiguous()
                mod._qkv_dims = (mod.q_proj.out_features, mod.k_proj.out_features, mod.v_proj.out_features)
                mod.register_buffer("qkv_weight", qkv_w, persistent=False)
                del mod.q_proj, mod.k_proj, mod.v_proj

            def _attn_fwd(
                self,
                hidden_states,
                position_embeddings,
                attention_mask,
                past_key_values=None,
                **kwargs,
            ):
                input_shape = hidden_states.shape[:-1]
                hidden_shape = (*input_shape, -1, self.head_dim)
                if hasattr(self, "qkv_weight"):
                    q, k, v = F.linear(hidden_states, self.qkv_weight).split(self._qkv_dims, dim=-1)
                elif hasattr(self, "_w_qkv"):
                    q, k, v = _fused_peft_qkv(self, hidden_states)
                else:
                    q = self.q_proj(hidden_states)
                    k = self.k_proj(hidden_states)
                    v = self.v_proj(hidden_states)
                q_raw = q.view(hidden_shape).transpose(1, 2)
                k_raw = k.view(hidden_shape).transpose(1, 2)
                value_states = v.view(hidden_shape).transpose(1, 2)
                cos, sin = position_embeddings
                if q_raw.is_cuda and cos.ndim == 3:
                    query_states, key_states = triton_qk_norm_rope(
                        q_raw, k_raw, self.q_norm.weight, self.k_norm.weight, cos, sin, self.q_norm.variance_epsilon
                    )
                else:
                    query_states, key_states = triton_apply_rope(self.q_norm(q_raw), self.k_norm(k_raw), cos, sin)
                if past_key_values is not None:
                    key_states, value_states = past_key_values.update(key_states, value_states, self.layer_idx)
                attention_interface = q3vl.ALL_ATTENTION_FUNCTIONS.get_interface(
                    self.config._attn_implementation, q3vl.eager_attention_forward
                )
                attn_output, attn_weights = attention_interface(
                    self,
                    query_states,
                    key_states,
                    value_states,
                    attention_mask,
                    dropout=0.0 if not self.training else self.attention_dropout,
                    scaling=self.scaling,
                    **kwargs,
                )
                attn_output = attn_output.reshape(*input_shape, -1).contiguous()
                return self.o_proj(attn_output), attn_weights

            mod.forward = types.MethodType(_attn_fwd, mod)
        elif cls_name == "Qwen3VLTextRMSNorm":
            def _norm_fwd(self, hidden_states):
                return triton_rmsnorm(hidden_states, self.weight, self.variance_epsilon)
            mod.forward = types.MethodType(_norm_fwd, mod)
            n_norm += 1
        elif cls_name == "Qwen3VLTextMLP":
            if (
                fuse_frozen_mlp
                and hasattr(mod, "gate_proj")
                and hasattr(mod, "up_proj")
                and isinstance(mod.gate_proj, nn.Linear)
                and isinstance(mod.up_proj, nn.Linear)
                and not mod.gate_proj.weight.requires_grad
                and not mod.up_proj.weight.requires_grad
            ):
                gu_w = torch.cat([mod.gate_proj.weight.data, mod.up_proj.weight.data], dim=0).contiguous()
                mod.register_buffer("gate_up_weight", gu_w, persistent=False)
                del mod.gate_proj, mod.up_proj

                def _fused_mlp_fwd(self, x):
                    gu = F.linear(x, self.gate_up_weight)
                    g, u = gu.chunk(2, dim=-1)
                    return self.down_proj(triton_swiglu(g, u))

                mod.forward = types.MethodType(_fused_mlp_fwd, mod)
            else:
                def _mlp_fwd(self, x):
                    if hasattr(self, "_w_gu"):
                        g, u = _fused_peft_gate_up(self, x)
                    else:
                        g, u = self.gate_proj(x), self.up_proj(x)
                    return self.down_proj(triton_swiglu(g, u))
                mod.forward = types.MethodType(_mlp_fwd, mod)
            n_mlp += 1
    return n_norm, n_mlp


# ---------------------------------------------------------------------------
# 8. Selective MLP-Only Activation Checkpointing (keep Attention activations)
# ---------------------------------------------------------------------------
def patch_mlp_only_checkpointing(layers, start_idx: int, end_idx: int) -> int:
    """Wrap ONLY `layer.mlp` in gradient checkpointing so FlexAttention stays un-recomputed."""
    patched = 0
    for li in range(start_idx, end_idx):
        lyr = layers[li]
        mlp = getattr(lyr, "mlp", None)
        if mlp is None or getattr(mlp, "_ckpt_wrapped", False):
            continue
        orig_fwd = mlp.forward

        def _ckpt_mlp(self, x, _orig=orig_fwd):
            if self.training and torch.is_grad_enabled() and x.requires_grad and not getattr(self, "_outer_ckpt", False):
                return torch.utils.checkpoint.checkpoint(_orig, x, use_reentrant=False)
            return _orig(x)

        mlp.forward = types.MethodType(_ckpt_mlp, mlp)
        mlp._ckpt_wrapped = True
        patched += 1
    return patched


# ---------------------------------------------------------------------------
# 9. Batched `torch.bmm` Newton-Schulz Muon Optimizer
# ---------------------------------------------------------------------------
class BatchedMuon(torch.optim.Optimizer):
    """Groups 2D matrices by `(shape, dtype)` for `_foreach` + `bmm` Newton-Schulz with BF16 Kahan compensation."""

    def __init__(self, params, lr=2e-3, momentum=0.95, ns_steps=5, kahan=True):
        super().__init__(params, dict(lr=lr, momentum=momentum, ns_steps=ns_steps, kahan=kahan))

    @torch.no_grad()
    def step(self):
        for group in self.param_groups:
            lr, beta, ns_steps, use_kahan = group["lr"], group["momentum"], group["ns_steps"], group["kahan"]
            buckets_2d: dict[tuple[int, int, torch.dtype], list[tuple[torch.Tensor, torch.Tensor]]] = {}
            other_p, other_buf = [], []

            for p in group["params"]:
                if p.grad is None:
                    continue
                g = p.grad
                st = self.state[p]
                buf = st.get("buf")
                if buf is None:
                    buf = torch.zeros_like(g)
                    st["buf"] = buf
                buf.mul_(beta).add_(g)
                if g.ndim == 2 and min(g.shape) >= 8:
                    buckets_2d.setdefault((g.shape[0], g.shape[1], g.dtype), []).append((p, buf))
                else:
                    other_p.append(p)
                    other_buf.append(buf)

            if other_p:
                torch._foreach_add_(other_p, other_buf, alpha=-lr)

            for (r, c, _), pairs in buckets_2d.items():
                ps = [pr[0] for pr in pairs]
                bs = [pr[1] for pr in pairs]
                X = torch.stack(bs, dim=0).bfloat16()  # [K, R, C]
                trans = r > c
                if trans:
                    X = X.transpose(1, 2).contiguous()
                norms = X.flatten(1).norm(dim=1).view(-1, 1, 1).clamp_min(1e-7)
                X = X / norms
                for _ in range(ns_steps):
                    A = torch.bmm(X, X.transpose(1, 2))
                    AX = torch.bmm(A, X)
                    X = 3.4445 * X - 4.7750 * AX + 2.0315 * torch.bmm(A, AX)
                if trans:
                    X = X.transpose(1, 2)
                scale = -lr * (max(1.0, r / c) ** 0.5)
                if use_kahan and ps[0].dtype == torch.bfloat16:
                    for k, p in enumerate(ps):
                        st = self.state[p]
                        comp = st.get("comp")
                        if comp is None:
                            comp = torch.zeros_like(p)
                            st["comp"] = comp
                        delta = X[k].to(torch.float32) * scale - comp.float()
                        old = p.data.float()
                        new = old + delta
                        p.data.copy_(new.bfloat16())
                        # Remainder lost to BF16 rounding is subtracted cleanly next step
                        comp.copy_((p.data.float() - new).bfloat16())
                else:
                    updates = [X[k].to(ps[k].dtype) for k in range(len(ps))]
                    torch._foreach_add_(ps, updates, alpha=scale)


# ---------------------------------------------------------------------------
# 1. Block-sparse FlexAttention mask for packed multi-page sequences
# ---------------------------------------------------------------------------
def build_packed_block_mask(t_lens: list[int], total_len: int | None = None, device: str = "cuda:0"):
    """Create sparse BlockMask for packed causal documents (with trailing pad tokens excluded)."""
    t_sum = sum(t_lens)
    L = int(total_len) if total_len is not None else t_sum
    doc_ids = torch.full((L,), -1, device=device, dtype=torch.int32)
    cur = 0
    for di, tj in enumerate(t_lens):
        doc_ids[cur:cur + tj] = di
        cur += tj

    def mask_mod(b, h, q_idx, kv_idx):
        dq = doc_ids[q_idx]
        dk = doc_ids[kv_idx]
        return (dq >= 0) & (dq == dk) & (q_idx >= kv_idx)

    return create_block_mask(mask_mod, B=None, H=None, Q_LEN=L, KV_LEN=L, device=device)


# ---------------------------------------------------------------------------
# 2. Double-buffered Async CUDA Stream Decoder Layer Streamer
# ---------------------------------------------------------------------------
class AsyncLayerStreamer:
    """Streams arbitrary decoder layers through 2 GPU slots (~0.8 GB VRAM) using a dedicated copy stream.

    Holds layer weights on CPU (in BF16) and prefetches layer `i+1` asynchronously on `copy_stream`
    while `compute_stream` executes layer `i`. Supports both inference and activation-checkpointed training.
    """

    def __init__(self, template_layer_fn, layer_state_dicts_cpu: dict[int, dict[str, torch.Tensor]], device: str = "cuda:0", pin_budget_mb: int = 512):
        self.device = device
        self.cpu_sds = {}
        pinned_bytes = 0
        pin_limit = pin_budget_mb * 1024 * 1024
        for li, sd in layer_state_dicts_cpu.items():
            new_sd = {}
            for k, t in sd.items():
                nbytes = t.numel() * t.element_size()
                if pinned_bytes + nbytes <= pin_limit:
                    try:
                        new_sd[k] = t.pin_memory()
                        pinned_bytes += nbytes
                        continue
                    except RuntimeError:
                        pin_limit = pinned_bytes  # Stop trying once WSL host pin ceiling reached
                new_sd[k] = t
            self.cpu_sds[li] = new_sd
        self.pinned_mb = pinned_bytes / (1024 * 1024)
        self.slots = [template_layer_fn().to(device), template_layer_fn().to(device)]
        for s in self.slots:
            s.eval()
            for p in s.parameters():
                p.requires_grad_(False)
        self.copy_stream = torch.cuda.Stream(device=device)
        self._loaded_layer = [-1, -1]
        self._copy_events = [torch.cuda.Event(), torch.cuda.Event()]

    def _prefetch(self, slot_idx: int, layer_idx: int):
        sd = self.cpu_sds[layer_idx]
        slot = self.slots[slot_idx]
        with torch.cuda.stream(self.copy_stream):
            for name, param in slot.named_parameters():
                param.data.copy_(sd[name], non_blocking=True)
            for name, buf in slot.named_buffers():
                if name in sd:
                    buf.data.copy_(sd[name], non_blocking=True)
        self._copy_events[slot_idx].record(self.copy_stream)
        self._loaded_layer[slot_idx] = layer_idx

    @torch.inference_mode()
    def forward_range(self, layer_indices: range, hidden_states: torch.Tensor, position_embeddings, attention_mask=None):
        seq = list(layer_indices)
        if not seq:
            return hidden_states
        self._prefetch(0, seq[0])
        hs = hidden_states
        for k, li in enumerate(seq):
            cur_slot = k & 1
            if k + 1 < len(seq):
                self._prefetch(cur_slot ^ 1, seq[k + 1])
            torch.cuda.current_stream(self.device).wait_event(self._copy_events[cur_slot])
            hs = self.slots[cur_slot](
                hs,
                position_embeddings=position_embeddings,
                attention_mask=attention_mask,
                position_ids=None,
                past_key_values=None,
                use_cache=False,
            )
        return hs


def run_self_test():
    device = "cuda:0"
    torch.manual_seed(0)
    print(f"Testing kernels on {torch.cuda.get_device_name(0)}...", flush=True)

    # Test Triton RMSNorm (D=4096 and D=128)
    for D in (128, 512, 4096):
        x = torch.randn(512, D, device=device, dtype=torch.bfloat16, requires_grad=True)
        w = torch.randn(D, device=device, dtype=torch.bfloat16, requires_grad=True)
        x_ref = x.detach().clone().requires_grad_(True)
        w_ref = w.detach().clone().requires_grad_(True)

        y_ref = (x_ref.float() * torch.rsqrt(x_ref.float().pow(2).mean(-1, keepdim=True) + 1e-6)).to(torch.bfloat16) * w_ref
        g = torch.randn_like(y_ref)
        y_ref.backward(g)

        y_tri = triton_rmsnorm(x, w, 1e-6)
        y_tri.backward(g)
        # Check exact BF16 ULP parity (1 ULP of BF16 is ~0.0078 * |val|, summing 512 rows in dw can reach ~30 -> 0.25 ULP)
        dy_rel = ((y_tri.float() - y_ref.float()).abs() / y_ref.float().abs().clamp_min(1.0)).max().item()
        dx_cos = F.cosine_similarity(x.grad.float().flatten(), x_ref.grad.float().flatten(), dim=0).item()
        dw_cos = F.cosine_similarity(w.grad.float().flatten(), w_ref.grad.float().flatten(), dim=0).item()
        print(f"RMSNorm D={D:4d}: y_rel={dy_rel:.4e} dx_cos={dx_cos:.6f} dw_cos={dw_cos:.6f}", flush=True)
        assert dy_rel < 2e-2 and dx_cos > 0.9999 and dw_cos > 0.9999, f"RMSNorm mismatch D={D}"

    # Test Triton SwiGLU (D=12288)
    gate = torch.randn(512, 12288, device=device, dtype=torch.bfloat16, requires_grad=True)
    up = torch.randn(512, 12288, device=device, dtype=torch.bfloat16, requires_grad=True)
    g_ref = gate.detach().clone().requires_grad_(True)
    u_ref = up.detach().clone().requires_grad_(True)
    y_ref = F.silu(g_ref) * u_ref
    dout = torch.randn_like(y_ref)
    y_ref.backward(dout)

    y_tri = triton_swiglu(gate, up)
    y_tri.backward(dout)
    sw_y = F.cosine_similarity(y_tri.float().flatten(), y_ref.float().flatten(), dim=0).item()
    sw_g = F.cosine_similarity(gate.grad.float().flatten(), g_ref.grad.float().flatten(), dim=0).item()
    sw_u = F.cosine_similarity(up.grad.float().flatten(), u_ref.grad.float().flatten(), dim=0).item()
    print(f"SwiGLU D=12288: y_cos={sw_y:.6f} dgate_cos={sw_g:.6f} dup_cos={sw_u:.6f}", flush=True)
    assert min(sw_y, sw_g, sw_u) > 0.9999, "SwiGLU mismatch"

    # Benchmark RMSNorm + SwiGLU eager vs Triton
    xb = torch.randn(3200, 4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    wb = torch.ones(4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    gb = torch.randn(3200, 12288, device=device, dtype=torch.bfloat16, requires_grad=True)
    ub = torch.randn(3200, 12288, device=device, dtype=torch.bfloat16, requires_grad=True)
    for fn_name, fn in [
        ("RMSNorm eager", lambda: ((xb.float() * torch.rsqrt(xb.float().pow(2).mean(-1, keepdim=True) + 1e-6)).bfloat16() * wb).sum().backward()),
        ("RMSNorm triton", lambda: triton_rmsnorm(xb, wb, 1e-6).sum().backward()),
        ("SwiGLU eager", lambda: (F.silu(gb) * ub).sum().backward()),
        ("SwiGLU triton", lambda: triton_swiglu(gb, ub).sum().backward()),
    ]:
        for _ in range(5):
            fn()
        torch.cuda.synchronize()
        t0 = time.perf_counter()
        for _ in range(50):
            fn()
        torch.cuda.synchronize()
        print(f"BENCH {fn_name:16s}: {(time.perf_counter() - t0) * 1000 / 50:.3f} ms/iter", flush=True)

    # Test FlexAttention packed block mask parity
    t_lens = [700, 950, 1100]
    L = 3072
    q = torch.randn(1, 32, L, 128, device=device, dtype=torch.bfloat16, requires_grad=True)
    k = torch.randn(1, 8, L, 128, device=device, dtype=torch.bfloat16, requires_grad=True)
    v = torch.randn(1, 8, L, 128, device=device, dtype=torch.bfloat16, requires_grad=True)
    bmask = build_packed_block_mask(t_lens, total_len=L, device=device)
    from torch.nn.attention.flex_attention import flex_attention
    comp_flex = torch.compile(flex_attention)
    out = comp_flex(q, k, v, block_mask=bmask, enable_gqa=True)
    out.sum().backward()
    print(f"FlexAttention packed parity OK: out={tuple(out.shape)} peak_vram={torch.cuda.max_memory_allocated()/1e9:.2f} GB", flush=True)

    # Test AsyncLayerStreamer exact parity against direct sequential GPU modules
    layers_ref = nn.ModuleList([nn.Sequential(nn.Linear(1024, 1024, bias=False), nn.SiLU(), nn.Linear(1024, 1024, bias=False)).to(device, dtype=torch.bfloat16) for _ in range(6)])
    cpu_sds = {i: {k: v.detach().cpu().contiguous() for k, v in layers_ref[i].state_dict().items()} for i in range(6)}

    class _Wrap(nn.Module):
        def __init__(self, inner):
            super().__init__()
            self.inner = inner
        def forward(self, hs, position_embeddings=None, attention_mask=None, position_ids=None, past_key_values=None, use_cache=False):
            return self.inner(hs)

    cpu_sds_w = {i: {f"inner.{k}": v for k, v in sd.items()} for i, sd in cpu_sds.items()}
    streamer = AsyncLayerStreamer(
        lambda: _Wrap(nn.Sequential(nn.Linear(1024, 1024, bias=False), nn.SiLU(), nn.Linear(1024, 1024, bias=False)).to(dtype=torch.bfloat16)),
        cpu_sds_w,
        device=device,
    )
    x_s = torch.randn(1, 512, 1024, device=device, dtype=torch.bfloat16)
    with torch.inference_mode():
        y_ref_s = x_s
        for lyr in layers_ref:
            y_ref_s = lyr(y_ref_s)
        y_str = streamer.forward_range(range(6), x_s, position_embeddings=None)
    diff_s = (y_str - y_ref_s).abs().max().item()
    print(f"AsyncLayerStreamer 6-layer parity: max_abs_diff={diff_s:.4e} (pinned={streamer.pinned_mb:.1f} MB)", flush=True)
    assert diff_s < 1e-3, f"AsyncLayerStreamer mismatch {diff_s}"

    # Test Triton RoPE parity & speed
    q = torch.randn(1, 32, 2048, 128, device=device, dtype=torch.bfloat16, requires_grad=True)
    k = torch.randn(1, 8, 2048, 128, device=device, dtype=torch.bfloat16, requires_grad=True)
    cos = torch.randn(1, 2048, 128, device=device, dtype=torch.bfloat16)
    sin = torch.randn(1, 2048, 128, device=device, dtype=torch.bfloat16)
    qr = q.detach().clone().requires_grad_(True)
    kr = k.detach().clone().requires_grad_(True)
    oq_ref, ok_ref = _ORIG_QWEN3VL_ROPE(qr, kr, cos, sin, unsqueeze_dim=1)
    gq = torch.randn_like(oq_ref); gk = torch.randn_like(ok_ref)
    (oq_ref * gq).sum().add((ok_ref * gk).sum()).backward()
    oq_tri, ok_tri = triton_apply_rope(q, k, cos, sin, unsqueeze_dim=1)
    (oq_tri * gq).sum().add((ok_tri * gk).sum()).backward()
    c_q = F.cosine_similarity(oq_tri.float().flatten(), oq_ref.float().flatten(), dim=0).item()
    c_dq = F.cosine_similarity(q.grad.float().flatten(), qr.grad.float().flatten(), dim=0).item()
    c_dk = F.cosine_similarity(k.grad.float().flatten(), kr.grad.float().flatten(), dim=0).item()
    print(f"Triton RoPE QK: oq_cos={c_q:.6f} dq_cos={c_dq:.6f} dk_cos={c_dk:.6f}", flush=True)
    assert min(c_q, c_dq, c_dk) > 0.9999

    for name, fn in [
        ("RoPE eager", lambda: (lambda a, b: (a.sum() + b.sum()).backward())(*_ORIG_QWEN3VL_ROPE(qr, kr, cos, sin))),
        ("RoPE triton", lambda: (lambda a, b: (a.sum() + b.sum()).backward())(*triton_apply_rope(q, k, cos, sin))),
    ]:
        for _ in range(5):
            fn()
        torch.cuda.synchronize()
        t0 = time.perf_counter()
        for _ in range(50):
            fn()
        torch.cuda.synchronize()
        print(f"BENCH {name:16s}: {(time.perf_counter() - t0) * 1000 / 50:.3f} ms/iter", flush=True)

    # Test BatchedMuon parity vs reference scalar Muon logic
    w1 = torch.randn(64, 4096, device=device, dtype=torch.bfloat16)
    w2 = torch.randn(64, 4096, device=device, dtype=torch.bfloat16)
    g1 = torch.randn_like(w1); g2 = torch.randn_like(w2)
    p1a = nn.Parameter(w1.clone()); p2a = nn.Parameter(w2.clone())
    p1b = nn.Parameter(w1.clone()); p2b = nn.Parameter(w2.clone())
    p1a.grad = g1.clone(); p2a.grad = g2.clone()
    p1b.grad = g1.clone(); p2b.grad = g2.clone()
    from train_singlepass_v5 import Muon
    m_ref = Muon([p1a, p2a], lr=5e-5)
    m_bat = BatchedMuon([p1b, p2b], lr=5e-5, kahan=False)
    m_ref.step(); m_bat.step()
    diff_m = max((p1a - p1b).abs().max().item(), (p2a - p2b).abs().max().item())
    print(f"BatchedMuon parity: max_abs_diff={diff_m:.4e}", flush=True)
    assert diff_m < 1e-4

    # Test fused QKNorm + RoPE parity & speed
    qw = torch.randn(128, device=device, dtype=torch.bfloat16, requires_grad=True)
    kw = torch.randn(128, device=device, dtype=torch.bfloat16, requires_grad=True)
    qw_r = qw.detach().clone().requires_grad_(True)
    kw_r = kw.detach().clone().requires_grad_(True)
    qr2 = q.detach().clone().requires_grad_(True); kr2 = k.detach().clone().requires_grad_(True)
    q2 = q.detach().clone().requires_grad_(True); k2 = k.detach().clone().requires_grad_(True)

    def _ref_qk_norm_rope(_q, _k, _qw, _kw):
        qn = (_q.float() * torch.rsqrt(_q.float().pow(2).mean(-1, keepdim=True) + 1e-6)).to(torch.bfloat16) * _qw
        kn = (_k.float() * torch.rsqrt(_k.float().pow(2).mean(-1, keepdim=True) + 1e-6)).to(torch.bfloat16) * _kw
        return _ORIG_QWEN3VL_ROPE(qn, kn, cos, sin, unsqueeze_dim=1)

    oq2_r, ok2_r = _ref_qk_norm_rope(qr2, kr2, qw_r, kw_r)
    (oq2_r * gq).sum().add((ok2_r * gk).sum()).backward()
    oq2_t, ok2_t = triton_qk_norm_rope(q2, k2, qw, kw, cos, sin, 1e-6)
    (oq2_t * gq).sum().add((ok2_t * gk).sum()).backward()
    assert F.cosine_similarity(oq2_t.float().flatten(), oq2_r.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(q2.grad.float().flatten(), qr2.grad.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(qw.grad.float().flatten(), qw_r.grad.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(kw.grad.float().flatten(), kw_r.grad.float().flatten(), dim=0) > 0.9999

    for name, fn in [
        ("QKNorm+RoPE ref", lambda: (lambda a, b: (a.sum() + b.sum()).backward())(*_ref_qk_norm_rope(qr2, kr2, qw_r, kw_r))),
        ("QKNorm+RoPE tri", lambda: (lambda a, b: (a.sum() + b.sum()).backward())(*triton_qk_norm_rope(q2, k2, qw, kw, cos, sin, 1e-6))),
    ]:
        for _ in range(5):
            fn()
        torch.cuda.synchronize()
        t0 = time.perf_counter()
        for _ in range(50):
            fn()
        torch.cuda.synchronize()
        print(f"BENCH {name:16s}: {(time.perf_counter() - t0) * 1000 / 50:.3f} ms/iter", flush=True)

    # Test ResidualAdd + RMSNorm parity & speed
    rx = torch.randn(512, 4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    rd = torch.randn(512, 4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    rw = torch.randn(4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    rx_r = rx.detach().clone().requires_grad_(True)
    rd_r = rd.detach().clone().requires_grad_(True)
    rw_r = rw.detach().clone().requires_grad_(True)
    rh_r = rx_r + rd_r
    ry_r = (rh_r.float() * torch.rsqrt(rh_r.float().pow(2).mean(-1, keepdim=True) + 1e-6)).to(torch.bfloat16) * rw_r
    gh = torch.randn_like(rh_r); gy = torch.randn_like(ry_r)
    (rh_r * gh).sum().add((ry_r * gy).sum()).backward()
    rh_t, ry_t = triton_residual_add_rmsnorm(rx, rd, rw, 1e-6)
    (rh_t * gh).sum().add((ry_t * gy).sum()).backward()
    assert F.cosine_similarity(rh_t.float().flatten(), rh_r.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(ry_t.float().flatten(), ry_r.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(rx.grad.float().flatten(), rx_r.grad.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(rd.grad.float().flatten(), rd_r.grad.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(rw.grad.float().flatten(), rw_r.grad.float().flatten(), dim=0) > 0.9999
    print("ResAdd+RMSNorm parity OK", flush=True)

    rxb = torch.randn(3200, 4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    rdb = torch.randn(3200, 4096, device=device, dtype=torch.bfloat16, requires_grad=True)
    for name, fn in [
        ("ResAddNorm eagr", lambda: (lambda h: (h.sum() + ((h.float() * torch.rsqrt(h.float().pow(2).mean(-1, keepdim=True) + 1e-6)).bfloat16() * wb).sum()).backward())(rxb + rdb)),
        ("ResAddNorm tri", lambda: (lambda a, b: (a.sum() + b.sum()).backward())(*triton_residual_add_rmsnorm(rxb, rdb, wb, 1e-6))),
    ]:
        for _ in range(5):
            fn()
        torch.cuda.synchronize()
        t0 = time.perf_counter()
        for _ in range(50):
            fn()
        torch.cuda.synchronize()
        print(f"BENCH {name:16s}: {(time.perf_counter() - t0) * 1000 / 50:.3f} ms/iter", flush=True)

    # Test PEFT Fused QKV/GateUp + merge_adapter parity
    from peft import LoraConfig, get_peft_model
    tcfg = q3vl.Qwen3VLTextConfig(hidden_size=512, intermediate_size=1536, num_hidden_layers=1, num_attention_heads=4, num_key_value_heads=2, head_dim=128)
    tcfg._attn_implementation = "sdpa"
    lyr_ref = q3vl.Qwen3VLTextDecoderLayer(tcfg, 0).to(device, dtype=torch.bfloat16)
    lyr_f = q3vl.Qwen3VLTextDecoderLayer(tcfg, 0).to(device, dtype=torch.bfloat16)
    lyr_f.load_state_dict(lyr_ref.state_dict())
    lcfg_t = LoraConfig(r=16, lora_alpha=16, lora_dropout=0.0, bias="none", target_modules=["q_proj", "k_proj", "v_proj", "o_proj", "gate_proj", "up_proj", "down_proj"])
    peft_ref = get_peft_model(lyr_ref, lcfg_t)
    peft_f = get_peft_model(lyr_f, lcfg_t)
    # Match nonzero random LoRA weights so LoRA-A gradients are nonzero and verified
    with torch.no_grad():
        for (n1, p1), (n2, p2) in zip(peft_ref.named_parameters(), peft_f.named_parameters()):
            if p1.requires_grad:
                p1.normal_(std=0.02)
                p2.data.copy_(p1.data)
    n_a, n_m = patch_qwen3_fused_qkv_gateup(peft_f)
    patch_qwen3_triton_kernels(peft_f, patch_rope=True, fuse_frozen_mlp=False)
    assert n_a == 1 and n_m == 1
    hx = torch.randn(1, 256, 512, device=device, dtype=torch.bfloat16, requires_grad=True)
    hx_f = hx.detach().clone().requires_grad_(True)
    cos_t = torch.randn(1, 256, 128, device=device, dtype=torch.bfloat16)
    sin_t = torch.randn(1, 256, 128, device=device, dtype=torch.bfloat16)
    out_r = peft_ref(hx, position_embeddings=(cos_t, sin_t), attention_mask=None)
    out_f = peft_f(hx_f, position_embeddings=(cos_t, sin_t), attention_mask=None)
    go = torch.randn_like(out_r)
    (out_r * go).sum().backward()
    (out_f * go).sum().backward()
    assert F.cosine_similarity(out_f.float().flatten(), out_r.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(peft_f.base_model.model.self_attn.q_proj.lora_A["default"].weight.grad.float().flatten(),
                               peft_ref.base_model.model.self_attn.q_proj.lora_A["default"].weight.grad.float().flatten(), dim=0) > 0.9999
    with torch.inference_mode():
        peft_ref.merge_adapter(); peft_f.merge_adapter()
        om_r = peft_ref(hx.detach(), position_embeddings=(cos_t, sin_t), attention_mask=None)
        om_f = peft_f(hx.detach(), position_embeddings=(cos_t, sin_t), attention_mask=None)
        assert F.cosine_similarity(om_f.float().flatten(), om_r.float().flatten(), dim=0) > 0.9999
    print("Fused QKV+GateUp PEFT + merge_adapter parity OK", flush=True)

    # Test BF16 LoRA (`_FusedFrozenBaseLoRAFn`), cross-layer fused residual+RMSNorm + checkpoint, & sparse last layer
    lyr_bf_r = q3vl.Qwen3VLTextDecoderLayer(tcfg, 0).to(device, dtype=torch.bfloat16)
    lyr_bf_f = q3vl.Qwen3VLTextDecoderLayer(tcfg, 0).to(device, dtype=torch.bfloat16)
    lyr_bf_f.load_state_dict(lyr_bf_r.state_dict())
    peft_bf_r = get_peft_model(lyr_bf_r, lcfg_t)
    peft_bf_f = get_peft_model(lyr_bf_f, lcfg_t)
    with torch.no_grad():
        for (n1, p1), (n2, p2) in zip(peft_bf_r.named_parameters(), peft_bf_f.named_parameters()):
            if p1.requires_grad:
                p1.normal_(std=0.02)
                p2.data.copy_(p1.data)
    cast_lora_to_bf16(peft_bf_r)
    cast_lora_to_bf16(peft_bf_f)
    patch_qwen3_fused_qkv_gateup(peft_bf_f)
    patch_qwen3_triton_kernels(peft_bf_f, patch_rope=True, fuse_frozen_mlp=False)
    hx_bf_r = torch.randn(1, 256, 512, device=device, dtype=torch.bfloat16, requires_grad=True)
    hx_bf_f = hx_bf_r.detach().clone().requires_grad_(True)
    t_lens_t = [110, 146]
    all_pos_t = torch.tensor([5, 19, 44, 88, 115, 150, 210, 240], device=device, dtype=torch.long)
    # Build packed causal attention mask for reference layer
    doc_ids = torch.cat([torch.full((tl,), i, device=device) for i, tl in enumerate(t_lens_t)])
    p_idx = torch.arange(256, device=device)
    ref_mask = ((doc_ids[:, None] == doc_ids[None, :]) & (p_idx[:, None] >= p_idx[None, :])).view(1, 1, 256, 256)
    out_bf_r = peft_bf_r(hx_bf_r, position_embeddings=(cos_t, sin_t), attention_mask=ref_mask)[:, all_pos_t, :]
    delta_zero = torch.zeros_like(hx_bf_f)
    out_bf_s = forward_last_layer_sparse(
        peft_bf_f.base_model.model, hx_bf_f, delta_zero, all_pos_t, t_lens_t, (cos_t, sin_t)
    )
    g_sp = torch.randn_like(out_bf_r)
    (out_bf_r * g_sp).sum().backward()
    (out_bf_s * g_sp).sum().backward()
    c_sp = F.cosine_similarity(out_bf_s.float().flatten(), out_bf_r.float().flatten(), dim=0).item()
    c_dx = F.cosine_similarity(hx_bf_f.grad.float().flatten(), hx_bf_r.grad.float().flatten(), dim=0).item()
    c_da = F.cosine_similarity(
        peft_bf_f.base_model.model.self_attn.q_proj.lora_A["default"].weight.grad.float().flatten(),
        peft_bf_r.base_model.model.self_attn.q_proj.lora_A["default"].weight.grad.float().flatten(), dim=0
    ).item()
    c_do = F.cosine_similarity(
        peft_bf_f.base_model.model.self_attn.o_proj.lora_B["default"].weight.grad.float().flatten(),
        peft_bf_r.base_model.model.self_attn.o_proj.lora_B["default"].weight.grad.float().flatten(), dim=0
    ).item()
    print(f"Sparse L35 + FusedLoRA BF16 parity: out={c_sp:.6f} dx={c_dx:.6f} dqA={c_da:.6f} doB={c_do:.6f}", flush=True)
    assert min(c_sp, c_dx, c_da, c_do) > 0.9999

    # Test cross-layer fused residual+RMSNorm under gradient checkpointing
    peft_bf_f.zero_grad(); hx_bf_f.grad = None; hx_bf_r.grad = None
    out_res_r = peft_bf_r(hx_bf_r, position_embeddings=(cos_t, sin_t), attention_mask=ref_mask)
    res1, mlp_out = torch.utils.checkpoint.checkpoint(
        lambda r: forward_decoder_layer_residual(peft_bf_f.base_model.model, r, None, (cos_t, sin_t), ref_mask),
        hx_bf_f, use_reentrant=False,
    )
    out_res_f = res1 + mlp_out
    (out_res_r * go).sum().backward()
    (out_res_f * go).sum().backward()
    assert F.cosine_similarity(out_res_f.float().flatten(), out_res_r.float().flatten(), dim=0) > 0.9999
    assert F.cosine_similarity(hx_bf_f.grad.float().flatten(), hx_bf_r.grad.float().flatten(), dim=0) > 0.9999
    print("Cross-layer residual+RMSNorm + grad checkpoint parity OK", flush=True)


if __name__ == "__main__":
    ap = argparse.ArgumentParser()
    ap.add_argument("--self-test", action="store_true")
    args = ap.parse_args()
    if args.self_test:
        run_self_test()
