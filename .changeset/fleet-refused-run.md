---
"@omega/sdk": patch
"@omega/cli": patch
"@omega/agent-server": patch
---

Fixed: a run that was refused, by a guardrail for example, ends the wait. `invoke` of `FleetClient` in `@omega/sdk` and in the Python client, and `omega fleet invoke`, went on asking until the time was up. They now return the run at once with its status.
