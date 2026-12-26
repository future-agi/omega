---
"@omega/cli": patch
---

Fixed: `omega sessions import` keeps the spaces and line breaks around a message, which it removed before, and says on stderr when a message was cut or old messages were left out because of the import limits.
