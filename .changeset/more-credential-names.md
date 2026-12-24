---
"@omega/cli": patch
---

Changed: approval cards, tool lines and tool output treat `encryption_key`, `signing_key`, `master_key` and `db_pass`, in their usual written forms, as names of a credential and hide the value. A number written in groups, such as `200_000`, stays as it is, and a line with very many quotes is shown with its values hidden.
