---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: when you end a turn with Esc, the check of its command line ends with it.

Upgrade: nothing to do. A `signal` given to `inspectCommand` now ends the check too; the line then counts as not checked to its end.
