---
"@omega/cli": patch
---

Fixed: when a workflow or an agent definition is wrong, `omega dev` and Studio now give the reasons, such as `$.edges[2].target: Edge target "bok" does not exist.`, instead of ending at "Invalid workflow definition:".
