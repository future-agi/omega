---
"@omega/cli": patch
---

Fixed: `omega memory mcp` stores and reads every character as it was sent. A letter with an accent, a Chinese character or an emoji could be saved damaged when its bytes reached Omega in two parts, as they can in a long message. An answer now also always has a `Content-Length` header when its request had one.
