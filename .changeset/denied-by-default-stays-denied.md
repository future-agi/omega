---
"@omega/core": patch
---

Fixed: a command policy that denies what no allow rule covers (`createOmegaWorkerCommandApproval`, and `commandApproval` of a sandbox) also denies such a line when it is nested too deeply or is too large to be read to its end. A line nested too deeply is denied even when each command in it is on the allow list, and is asked about when the list has `*`. A policy without that default still asks about the line.
