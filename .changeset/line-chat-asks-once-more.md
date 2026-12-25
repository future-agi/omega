---
"@omega/cli": patch
---

Fixed: a slip at a question is no longer a no. After a wrong key in the line chat (`--no-tui`), or a yes with a typing mistake such as `yse` in either chat, Omega names the keys that count and asks once more. `stop`, `cancel`, `wait` and `don't` are a no at once at every question, and so is `nope`; Enter alone stays a no in the line chat.
