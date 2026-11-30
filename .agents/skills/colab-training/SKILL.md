---
name: colab-training
description: >-
  Run long-running GPU training and evaluation jobs on Google Colab via `colab --auth adc`
  without losing VMs to idle timeouts, exit teardowns, or Windows BOM errors.
---

# Colab CLI Training Runbook

1. **Session lifecycle**:
   - Always create persistent sessions with `colab --auth adc new --gpu <H100|A100|L4>`.
   - **Never** use `colab run` for training — it tears down the VM immediately on any exit.
   - **Never** detach training (`start_new_session=True` / `nohup`) behind an idle kernel — Colab reaps idle kernels after ~30 minutes.
   - Always run training in the foreground with `colab --auth adc exec -s <id> --timeout 0` (running in a background shell task locally).

2. **Windows / PowerShell safety**:
   - Never write or pipe Python scripts to Colab using PowerShell `Set-Content -Encoding utf8` or PowerShell stdin piping (injects UTF-8 BOM `U+FEFF`, which crashes IPython with `SyntaxError`).
   - Always pass code via Python `subprocess.run(['colab', '--auth', 'adc', 'exec', '-s', sid, '--timeout', '0'], input=code, text=True)` or `write_file`.

3. **Checkpoint durability**:
   - Set `save_steps=100` (or <= 35-40 min per checkpoint).
   - Download checkpoints to local disk (`benchmarks/local-data/`) as soon as they land — never leave trained weights only on ephemeral `/content`.
   - Verify step 1-10 live in the log before moving on to other work.
