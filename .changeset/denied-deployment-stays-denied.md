---
"@omega/core": patch
---

Fixed: a command policy that denies what no allow rule covers (`createOmegaWorkerCommandApproval`, and `commandApproval` of a sandbox) also denies such a line when it would change a deployment, and does not ask about it. To be asked, allow the command or name it in `requireApprovalFor`. A policy without that default still asks.
