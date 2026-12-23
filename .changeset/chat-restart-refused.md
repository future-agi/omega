---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: in the full-screen chat, a message now survives the restart of its model server also when the server refuses connections while it starts. Before, only the first drop was waited out, and the refusals after it used up the remaining tries within a few seconds. The chat waits longer for a refused connection only when that server was there before in this chat: it answered, or it closed or reset a connection. A local server that was never started is still reported within 3.5 seconds. How often a request is sent does not change.

Upgrade: nothing to change. In `@omega/core`, only a retry with `connectionBackoff: { includeCallerRule: true }` waits differently.
