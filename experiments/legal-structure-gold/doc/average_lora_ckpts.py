#!/usr/bin/env python3
"""End-of-epoch SWA (Stochastic Weight Averaging) for PEFT LoRA adapter_model.safetensors."""
import argparse
import shutil
from pathlib import Path
import torch
from safetensors.torch import load_file, save_file


def main():
    ap = argparse.ArgumentParser()
    ap.add_argument("ckpts", nargs="+", help="Checkpoint directories containing adapter_model.safetensors")
    ap.add_argument("-o", "--out", required=True, help="Output adapter directory")
    args = ap.parse_args()

    ckpt_dirs = [Path(c) for c in args.ckpts]
    out_dir = Path(args.out)
    out_dir.mkdir(parents=True, exist_ok=True)

    # Copy config/tokenizer files from the last checkpoint
    for f in ckpt_dirs[-1].iterdir():
        if f.is_file() and f.name != "adapter_model.safetensors":
            shutil.copy2(f, out_dir / f.name)

    acc = None
    n = len(ckpt_dirs)
    for d in ckpt_dirs:
        sd = load_file(str(d / "adapter_model.safetensors"), device="cpu")
        if acc is None:
            acc = {k: v.to(torch.float32) for k, v in sd.items()}
            dtypes = {k: v.dtype for k, v in sd.items()}
        else:
            for k, v in sd.items():
                acc[k] += v.to(torch.float32)

    avg = {k: (v / n).to(dtypes[k]) for k, v in acc.items()}
    save_file(avg, str(out_dir / "adapter_model.safetensors"))
    print(f"Averaged {n} checkpoints -> {out_dir / 'adapter_model.safetensors'} ({len(avg)} tensors)")


if __name__ == "__main__":
    main()
