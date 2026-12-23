---
"@omega/studio": patch
"@omega/studio-protocol": patch
---

Fixed: in Studio, a chat reply's tool call that you approved with changed arguments now shows the arguments it ran with, also after a reload. Before, the reply kept the arguments the model had asked for. A call you approved as it was reads as before: the reply does not show a value that your own code, such as a `beforeTool` middleware, added to it. A call you changed is shown whole, as it ran, with such a value if you left it in.

The call's `studio.tool.started` event now says `argumentsEdited: true` when the person who approved the call changed its arguments. Runs recorded earlier do not say it, and their replies read as before.
