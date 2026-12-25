---
"@omega/cli": patch
---

Fixed: `omega auth --help` says what `omega auth status` shows of a stored key: at most its last four characters, and none of a value shorter than 20 characters. Before, the help said that no secrets are printed.
