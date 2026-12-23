---
"@omega/studio": patch
---

Fixed: in Studio, a chat reply's tool call that you approved with changed arguments now shows the arguments it ran with, also after a reload and when the approval itself can no longer be read. Before, the reply kept the arguments the model had asked for.
