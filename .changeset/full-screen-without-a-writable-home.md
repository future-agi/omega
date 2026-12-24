---
"@omega/cli": patch
---

Fixed: `omega chat` opens its full screen again when `~/.omega` (or `OMEGA_HOME`) cannot be written, as in 1.9.0: a home that belongs to another user, a read-only disk or a file in its place. `omega chat send` cannot reach such a chat.

Upgrade: nothing to do.
