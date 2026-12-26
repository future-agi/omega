---
"@omega/core": patch
"@omega/cli": patch
---

Changed: in the full-screen chat, a message now survives the restart of its model server also when the server refuses connections while it starts. The chat then tries for up to 10 seconds and counts the seconds on the screen; Esc or Ctrl-C ends the wait. Before, the message failed sooner. It waits so long only when that server was there before in this chat: it answered, or it closed or reset a connection. A local server that was never started is still reported within 3.5 seconds. How often a request is sent does not change.

Upgrade: nothing to change. In `@omega/core`, only a retry with `connectionBackoff: { includeCallerRule: true }` waits differently.
