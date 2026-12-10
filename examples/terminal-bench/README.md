# Terminal-Bench adapter

Omega runs on the official Harbor `terminal-bench@2.0` harness via the adapter
`omega_tb_agent.py` (`OmegaTerminalBenchAgent`). This directory holds the adapter,
task list, diagnostics, and local infrastructure helpers. The experiment contract
and current evidence posture live in
[`../../experiments/terminal-bench-2/`](../../experiments/terminal-bench-2/).

## Files

- `omega_tb_agent.py`: Harbor adapter that launches the Omega bridge.
- `tb2-tasks.txt`: task names used by the local launch scripts.
- `prepull-images.sh`: serially warms the task-image cache.
- `tb-diagnose.mjs`: summarizes local run failures without grading task output.

## Preparing images

Pulling images serially avoids racing concurrent pulls with local image cleanup:

```bash
bash examples/terminal-bench/prepull-images.sh

# For a non-default Docker daemon, provide its socket explicitly.
DOCKER_HOST=unix:///path/to/docker.sock \
  bash examples/terminal-bench/prepull-images.sh
```

`prepull-images.sh` pulls each `alexgshaw/<task>:20251031` one at a time with retries,
and only prunes dangling images between pulls. Do not run destructive image cleanup
while Harbor is pulling or running task images.

## Evidence

This repository does not retain a public Terminal-Bench score. Generated Harbor
jobs belong under `.omega/experiments/terminal-bench-2/`, and a result is publishable
only with the external grader output, run configuration, source revision, and a
reviewed evidence record.
