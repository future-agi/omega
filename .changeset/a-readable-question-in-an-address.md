---
"@omega/cli": patch
---

Fixed: `omega chat` said of a page address with a readable question in it, such as `?q=average rent berlin 2025`, that it carries something that looks like a key or a password. What stands behind the question mark is now judged like the rest of the address: words, dates and article numbers are no key. What stands behind the `#` is judged in the same way.
