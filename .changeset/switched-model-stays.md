---
"@omega/cli": patch
"@omega/studio": patch
---

Fixed: **Switch to a real model** in Studio holds for every new chat with that agent. It held for one chat only, and pressed before the first message it did nothing: the offline echo model went on answering. Now the first message, a chat started from Home and every later chat with it in this browser use the model you chose, as long as its provider has a key. The choice belongs to the project: another project on the same address starts without it.

Upgrade: a model that you picked for an agent in Studio before this version is not taken over, so the agent's own model answers. Pick it again. Only the offline echo model stays picked.
