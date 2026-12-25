---
"@omega/sdk": patch
"@omega/cli": patch
"@omega/agent-server": patch
---

Fixed: a finished run comes back with the agent's answer. `invoke` and `getRun` of `FleetClient` in `@omega/sdk`, and `invoke` and `get_run` in the Python client, left out the messages that a Console or Workspace server sends beside the run, so `output` was empty. They now fill `messages`, and `output` is the last text the agent wrote when the server names no output of its own. `omega fleet invoke` prints the answer on a terminal, and `--json` has the added fields `output` and `messages`. Its plain text through a pipe is the same as before.
