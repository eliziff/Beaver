"""Export SinglePassLegalHead (HEADV601 binary) & merge LoRA -> Q5_K_M GGUF (no lm_head), plus CPU C++ parity check."""
import argparse
import os
import struct
import subprocess
import sys
import tempfile
import time
from pathlib import Path

import numpy as np
import torch


def export_head_bin(head_pt: Path, out_bin: Path):
    sd = torch.load(head_pt, map_location="cpu", weights_only=True)
    d_hid, d_in = sd["proj.1.weight"].shape
    n_regions = sd["region_head.weight"].shape[0]
    nhead = 8
    d_ff = sd["enc.layers.0.linear1.weight"].shape[0]
    n_enc = sum(1 for k in sd if k.startswith("enc.layers.") and k.endswith(".norm1.weight"))

    ordered_keys = [
        "layer_weights",
        "proj.0.weight", "proj.0.bias", "proj.1.weight", "proj.1.bias",
        "geom_proj.0.weight", "geom_proj.0.bias", "geom_proj.2.weight", "geom_proj.2.bias",
    ]
    for l in range(n_enc):
        p = f"enc.layers.{l}"
        ordered_keys += [
            f"{p}.norm1.weight", f"{p}.norm1.bias",
            f"{p}.self_attn.in_proj_weight", f"{p}.self_attn.in_proj_bias",
            f"{p}.self_attn.out_proj.weight", f"{p}.self_attn.out_proj.bias",
            f"{p}.norm2.weight", f"{p}.norm2.bias",
            f"{p}.linear1.weight", f"{p}.linear1.bias",
            f"{p}.linear2.weight", f"{p}.linear2.bias",
        ]
    ordered_keys += [
        "region_head.weight", "region_head.bias",
        "starts_head.weight", "starts_head.bias",
        "mref_head.0.weight", "mref_head.0.bias", "mref_head.2.weight", "mref_head.2.bias",
        "ord_q.weight", "ord_q.bias", "ord_k.weight", "ord_k.bias",
        "ord_pair_bias.0.weight", "ord_pair_bias.0.bias", "ord_pair_bias.2.weight", "ord_pair_bias.2.bias",
        "native_ord_logit",
        "reorder_gate.0.weight", "reorder_gate.0.bias", "reorder_gate.2.weight", "reorder_gate.2.bias",
    ]

    out_bin.parent.mkdir(parents=True, exist_ok=True)
    with open(out_bin, "wb") as f:
        f.write(b"HEADV601")
        f.write(struct.pack("<6I", d_in, d_hid, n_regions, nhead, d_ff, n_enc))
        for k in ordered_keys:
            arr = np.ascontiguousarray(sd[k].detach().float().cpu().numpy(), dtype=np.float32)
            f.write(arr.tobytes())
    print(f"Exported HeadV6 binary -> {out_bin} ({out_bin.stat().st_size / 1e6:.2f} MB, d_in={d_in}, d_hid={d_hid}, enc={n_enc})", flush=True)


def run_cpu_parity_test(head_pt: Path, cache_pt: Path, cpp_bin: Path):
    sys.path.insert(0, str(Path(__file__).resolve().parent))
    sys.path.insert(0, "/root/qwen_infer")
    from iterate_head_v6 import SinglePassLegalHeadV6

    sd = torch.load(head_pt, map_location="cpu", weights_only=True)
    head = SinglePassLegalHeadV6(d_in=4096, d_hid=384, n_regions=15)
    head.load_state_dict(sd, strict=True)
    head.eval()

    cache = torch.load(cache_pt, map_location="cpu", weights_only=False)
    samples = [it for it in cache if int(it["h36_l"].shape[0]) >= 2][:20]
    with tempfile.TemporaryDirectory() as td:
        td_p = Path(td)
        hbin = td_p / "head.bin"
        export_head_bin(head_pt, hbin)
        worst = [0.0, 0.0, 0.0, 0.0]
        ord_ok = 0
        for sample in samples:
            h24 = sample["h24_l"].float()
            h30 = sample["h30_l"].float()
            h36 = sample["h36_l"].float()
            geom = sample["geom"].float()
            n_lines = int(h36.shape[0])

            with torch.no_grad():
                hf = head.fuse_lines(h24.unsqueeze(0), h30.unsqueeze(0), h36.unsqueeze(0))
                reg_pt, sta_pt, mref_pt, ord_pt, reord_pt = head(hf, geom)
                p_reord = float(torch.sigmoid(reord_pt))
                om = ord_pt
                score = om - om.T
                ord_model = torch.argsort(-torch.sigmoid(score).sum(dim=-1)).tolist()
                ord_pt_gated = list(range(n_lines)) if p_reord < 0.5 else ord_model

            fin = td_p / "feat.bin"
            fout = td_p / "out.bin"
            with open(fin, "wb") as f:
                f.write(struct.pack("<I", n_lines))
                for t in (h24, h30, h36, geom):
                    f.write(np.ascontiguousarray(t.numpy(), dtype=np.float32).tobytes())
            subprocess.run([str(cpp_bin), "--test-head", str(hbin), str(fin), str(fout)], check=True)
            raw = fout.read_bytes()
            off = 0
            reg_c = np.frombuffer(raw, dtype=np.float32, count=n_lines * 15, offset=off).reshape(n_lines, 15); off += n_lines * 15 * 4
            sta_c = np.frombuffer(raw, dtype=np.float32, count=n_lines, offset=off); off += n_lines * 4
            mref_c = np.frombuffer(raw, dtype=np.float32, count=n_lines * 2, offset=off).reshape(n_lines, 2); off += n_lines * 2 * 4
            reord_c = np.frombuffer(raw, dtype=np.float32, count=1, offset=off)[0]; off += 4
            ord_c = np.frombuffer(raw, dtype=np.int32, count=n_lines, offset=off).tolist()

            worst[0] = max(worst[0], float(np.max(np.abs(reg_pt.numpy() - reg_c))))
            worst[1] = max(worst[1], float(np.max(np.abs(sta_pt.numpy() - sta_c))))
            worst[2] = max(worst[2], float(np.max(np.abs(mref_pt.numpy() - mref_c))))
            worst[3] = max(worst[3], abs(float(reord_pt.item()) - float(reord_c)))
            if ord_pt_gated == ord_c:
                ord_ok += 1

    print(
        f"HEADV6_CPP_PARITY ({len(samples)} pages): max_abs_diff reg={worst[0]:.2e} sta={worst[1]:.2e} mref={worst[2]:.2e} reord={worst[3]:.2e} order_match={ord_ok}/{len(samples)}",
        flush=True,
    )
    assert max(worst) < 1e-3 and ord_ok == len(samples), "HeadV6 C++ vs PyTorch parity mismatch!"


def export_gguf(
    ckpt_dir: Path,
    out_gguf: Path,
    quant: str = "Q5_K_M",
    base_model: str = "Qwen/Qwen3-VL-8B-Instruct",
    out_mmproj: Path | None = None,
    text_only: bool = False,
    gguf_tmp: Path | None = None,
    hf_tmp: Path | None = None,
):
    import gc, shutil
    from transformers import AutoModelForCausalLM, AutoProcessor, AutoTokenizer, Qwen3VLForConditionalGeneration
    from peft import PeftModel

    t0 = time.time()
    h_tmp = hf_tmp or Path("/mnt/d/hf_export_tmp")
    g_tmp = gguf_tmp or Path("/mnt/f/gguf_export_tmp")
    shutil.rmtree(h_tmp, ignore_errors=True)
    shutil.rmtree(g_tmp, ignore_errors=True)
    h_tmp.mkdir(parents=True, exist_ok=True)
    g_tmp.mkdir(parents=True, exist_ok=True)
    try:
        merged_dir = h_tmp / "merged_bf16"
        f16_gguf = g_tmp / "model-f16.gguf"
        q_gguf = g_tmp / f"model-{quant.lower()}.gguf"

        print(f"Merging {ckpt_dir} into {base_model} on CPU (text_only={text_only})...", flush=True)
        if text_only:
            model = AutoModelForCausalLM.from_pretrained(
                base_model, torch_dtype=torch.bfloat16, device_map="cpu", low_cpu_mem_usage=True
            )
            processor = AutoTokenizer.from_pretrained(base_model)
        else:
            model = Qwen3VLForConditionalGeneration.from_pretrained(
                base_model, torch_dtype=torch.bfloat16, device_map="cpu", low_cpu_mem_usage=True
            )
            processor = AutoProcessor.from_pretrained(base_model)
        model = PeftModel.from_pretrained(model, str(ckpt_dir))
        model = model.merge_and_unload()
        merged_dir.mkdir(parents=True, exist_ok=True)
        model.save_pretrained(str(merged_dir), max_shard_size="2GB")
        processor.save_pretrained(str(merged_dir))
        del model
        gc.collect()
        print(f"Merged in {time.time()-t0:.1f}s. Converting to F16 GGUF...", flush=True)

        if out_mmproj is not None and not text_only:
            out_mmproj.parent.mkdir(parents=True, exist_ok=True)
            subprocess.run(
                [sys.executable, "/root/llama.cpp/convert_hf_to_gguf.py", str(merged_dir), "--mmproj", "--outfile", str(out_mmproj), "--outtype", "q8_0"],
                check=True,
            )
            print(f"Exported mmproj -> {out_mmproj} in {time.time()-t0:.1f}s", flush=True)

        subprocess.run([sys.executable, "/root/llama.cpp/convert_hf_to_gguf.py", str(merged_dir), "--outfile", str(f16_gguf), "--outtype", "f16"], check=True)
        shutil.rmtree(merged_dir, ignore_errors=True)
        subprocess.run(["/root/llama.cpp/build/bin/llama-quantize", str(f16_gguf), str(q_gguf), quant], check=True)
        f16_gguf.unlink(missing_ok=True)
        out_gguf.parent.mkdir(parents=True, exist_ok=True)
        subprocess.run([sys.executable, "/root/qwen_infer/strip_lm_head.py", str(q_gguf), str(out_gguf)], check=True)
        print(f"Exported stripped single-pass GGUF -> {out_gguf} in {time.time()-t0:.1f}s", flush=True)
    finally:
        shutil.rmtree(h_tmp, ignore_errors=True)
        shutil.rmtree(g_tmp, ignore_errors=True)


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("--base-model", default="Qwen/Qwen3-VL-8B-Instruct")
    ap.add_argument("--text-only", action="store_true")
    ap.add_argument("--head-pt", type=Path)
    ap.add_argument("--head-out", type=Path)
    ap.add_argument("--ckpt-dir", type=Path)
    ap.add_argument("--out-gguf", type=Path)
    ap.add_argument("--out-mmproj", type=Path, default=None)
    ap.add_argument("--gguf-tmp", type=Path, default=Path("/mnt/f/gguf_export_tmp"))
    ap.add_argument("--hf-tmp", type=Path, default=Path("/mnt/d/hf_export_tmp"))
    ap.add_argument("--quant", default="Q5_K_M")
    ap.add_argument("--test-parity", action="store_true")
    ap.add_argument("--cache-pt", type=Path, default=Path("/root/qwen_infer/dual_cache_2k/val_lines.pt"))
    ap.add_argument("--cpp-bin", type=Path, default=Path("/root/qwen_infer/qwen3vl_singlepass_batched"))
    args = ap.parse_args()

    if args.test_parity:
        run_cpu_parity_test(args.head_pt, args.cache_pt, args.cpp_bin)
        return
    if args.head_pt and args.head_out:
        export_head_bin(args.head_pt, args.head_out)
    if args.ckpt_dir and args.out_gguf:
        export_gguf(
            args.ckpt_dir,
            args.out_gguf,
            quant=args.quant,
            base_model=args.base_model,
            out_mmproj=args.out_mmproj,
            text_only=args.text_only,
            gguf_tmp=args.gguf_tmp,
            hf_tmp=args.hf_tmp,
        )


if __name__ == "__main__":
    main()
