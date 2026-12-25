---
"@omega/cli": patch
"@omega/agent-harness": patch
---

Changed: when an answer is still cut at the output limit, the line `truncated: output limit` is followed by one that says the answer is not complete and how to get the rest. It shows in `omega chat`, `omega run`, `omega code-worker` and `omega agents`; `--json` output and saved chats do not have it, as before.
