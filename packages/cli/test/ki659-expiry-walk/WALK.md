# KI-659 expiry walk (built CLI, echo provider, temp run store)

Commit under test: af0bb3bd0d7e6f0a02d3fac1dd613257ea2105d4

Park a run with expiresAfterMs 2000:
```
$ node <tmp>/park.mjs <tmp>/runs.json
workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619 waiting
[exit 0]
```

Run id: workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619

```
$ node packages/cli/bin/omega.mjs workflow list --run-store <tmp>/runs.json
Workflow run store: <tmp>/runs.json
Runs: 1

- workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619 expired workflow=reply-or-move-on-quickly steps=2 checkpoints=2 events=0
  Waiting for an answer to customer-reply
  Answer it: omega workflow resume workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619 --resume-key customer-reply --value <answer> --run-store <tmp>/runs.json
[exit 0]
```

```
$ node packages/cli/bin/omega.mjs workflow expire --dry-run --run-store <tmp>/runs.json
- workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619 expired at 2026-11-25T02:53:31.448Z: due
Due runs: 1
[exit 0]
```

```
$ node packages/cli/bin/omega.mjs workflow expire --run-store <tmp>/runs.json
- workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619 expired at 2026-11-25T02:53:31.448Z: resumed, succeeded
Expired runs: 1 resumed, 0 skipped
[exit 0]
```

```
$ node packages/cli/bin/omega.mjs workflow get workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619 --run-store <tmp>/runs.json
Workflow run: workflow_run_bdf3cd46-bb7c-4b25-87a9-c3d8b827a619
Store: <tmp>/runs.json
Workflow: reply-or-move-on-quickly
Trace: trace_b38102ce-ebc5-43f7-80af-696ab9133915
Status: succeeded
Steps: 4
Checkpoints: 5
Stream events: 0

Output: {"answer":"no reply","expired":true}
[exit 0]
```
