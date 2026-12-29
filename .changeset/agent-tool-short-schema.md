---
"@omega/core": patch
---

Fixed: `createAgentTool` takes the short `inputSchema` that `tool()` takes, such as `{ question: "string" }`. It accepted that form before, but told the model about no parameters, so the model had to guess them and the specialist got whatever it sent. A JSON Schema is used as it is. An object is read as the short form only where `tool()` reads it so too, such as `{ title: "string" }`, a parameter called `title`.

Upgrade: nothing to change in your code. A call with a missing, extra or wrong argument no longer reaches the specialist: the model is told what is wrong and can call again.
