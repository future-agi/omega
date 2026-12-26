---
"@omega/cli": patch
---

Fixed: when `omega permissions trust-directory`, `omega hooks import`, `omega hub` or `omega deploy` is stopped with Ctrl+Z at its question, an answer typed right behind `fg` does not count. The command says that the question is not answered, as for an answer typed later.
