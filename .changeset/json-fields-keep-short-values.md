---
"@omega/cli": patch
---

Fixed: `--json --events` keeps exit codes, counts, call ids and other short values in every home. A saved key is still hidden in every field, and its start from 4 characters on.
