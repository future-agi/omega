---
"@omega/core": patch
"@omega/agent-harness": patch
---

Fixed: a connected (MCP) tool that has an argument of its own named `callId`, such as the id of a phone call, gets it. Omega keeps the id of the tool call under that name, and left the model's value out: a tool that needs it could not be called at all, and one that may have it was called without it. The server now gets the arguments as the model gave them. A `callId` counts too when a permission is granted for these exact arguments, and when Omega looks whether a call was made before.

Upgrade: nothing has to be done. Your own tools, written with `tool()` or as a plain object, still get the id of the call in `input.callId`, and in `context.toolCallId`.
