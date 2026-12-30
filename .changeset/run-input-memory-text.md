---
"@omega/cli": patch
---

Fixed: in chat, a turn's memory record holds what the user typed (through the run option `typedInput`), not the recalled-fact prefix or an `@file` body, and `/compact` no longer stores its summary prompt or the summary as conversation memory.
