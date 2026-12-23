---
"@omega/cli": patch
---

Fixed: `omega run`, `omega validate` and `omega contract` in a folder without `omega.agent.json` now also say how to create an agent project (`omega init my-agent`), and that `omega chat` needs none. The first part of the message and the exit code are unchanged.
