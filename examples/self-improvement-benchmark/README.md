# Self-Improvement Benchmark Inputs

This directory contains static public/private-boundary inputs and an agent spec for self-improvement benchmark import and release-gate examples. It does not include generated benchmark runs or results.

The inputs contain no private solution content. The private answer file is only a placeholder marker so import code can exercise the expected shape without exposing an answer key.

Contents:

- `task.public.json`: public task description visible to a benchmark runner.
- `data/public/`: public task shape used by SIA-style import adapters.
- `data/private/`: placeholder private-data boundary; no held-out answer content is stored here.
- `private_answer.placeholder.txt`: intentionally empty private-answer placeholder.
- `agents.json`: sample target agent references.
- `omega.agent.json`: minimal release spec for proving the benchmark gate can become release evidence.

## CLI Smoke

From the `omega` workspace root:

```bash
mkdir -p .omega/tmp

# Set this to a completed benchmark run produced outside the repository.
export OMEGA_SELF_IMPROVEMENT_RUN_DIR=/path/to/run

node packages/cli/dist/index.js bench self-improvement-import \
  "$OMEGA_SELF_IMPROVEMENT_RUN_DIR" \
  --task-dir examples/self-improvement-benchmark \
  --task-id fixture-self-improvement \
  --metric-direction score:higher \
  --metric-direction missing_reasoning:lower \
  --out .omega/tmp/self-improvement-evidence.json \
  --json

node packages/cli/dist/index.js bench self-improvement-gate \
  .omega/tmp/self-improvement-evidence.json \
  --metric score \
  --min-score 1 \
  --require-private-boundary \
  --require-no-leak \
  --out .omega/tmp/self-improvement-gate.json \
  --json

node packages/cli/dist/index.js release create \
  --spec examples/self-improvement-benchmark/omega.agent.json \
  --store .omega/tmp/self-improvement-releases.json \
  --policy development \
  --eval-result .omega/tmp/self-improvement-gate.json \
  --require-benchmark-gate-pass \
  --json
```

Generated run directories, logs, code, notes, and result JSON stay outside the repository. The release command accepts the full gate output and imports its nested `evalResult`, preserving source, task id, generation counts, redaction posture, and anti-leak status as benchmark release evidence.
