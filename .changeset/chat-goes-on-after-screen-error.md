---
"@omega/cli": patch
---

Fixed: the chat no longer closes when a part of its screen fails a second time. It goes on in plain text in the same window: the running answer continues, the draft stays, and you can write, answer approvals and stop with Ctrl-C. `/restart` brings the normal screen back.

If the chat has to close because nothing can be drawn, it says what happened and which command opens it again, also after `--fullscreen`. Before, it could end with "memory access out of bounds" instead of that message.
