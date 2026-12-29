---
"@omega/core": patch
---

Fixed: the tool of `createCodeInterpreterTool` works in an agent. The runtime adds the call's own `callId` to the arguments of every tool, and this tool refused any argument besides `code` and `language`, so each call of a model ended with `CodeInterpreterError (invalid_input): the arguments are not valid [arguments]`. Any other extra argument is still refused.

Upgrade: nothing to change. If you wrapped the tool only to take `callId` out of its arguments, you can remove the wrapper.
