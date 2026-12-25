---
"@omega/studio": patch
---

Fixed: in Studio, a chat reply's tool call that you approved with changed arguments now shows the arguments it ran with, also after a reload. Before, the reply kept the arguments the model had asked for. A changed call is shown whole, as it ran, also with a value that your own code, such as a `beforeTool` middleware, had added before you saw it, if you left it in. A call you approved as it was, and one from a run recorded earlier, read as before: without what your code added when the model streams its answer, and as the call started with a provider that does not stream.
