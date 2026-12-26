---
"@omega/core": patch
---

Fixed: when a person changes a tool call's arguments while approving it, the `call` that `onToolResult` and the `result` events of `streamRun` give is now the call that ran. Before, it still held the arguments the model asked for, although the tool had run with the changed ones. A call that a journal answers later is given as it ran, too.

Upgrade: nothing to do unless your `onToolResult` reads `context.call.arguments` to see what the model asked for. `onToolPlan` and the transcript still give that. A call nobody changed is given as before.
