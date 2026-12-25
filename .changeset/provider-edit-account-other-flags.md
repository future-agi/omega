---
"@omega/cli": patch
---

Added: `omega provider edit <account>` changes the `--label` or `--endpoint` of a saved account. With `--base-url`, `--header`, `--default-model` or another flag that an account does not have it says so on stderr, changes nothing and exits 1.
