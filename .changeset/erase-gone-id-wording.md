---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: `omega memory delete <id> --erase` on an id that is already gone no longer says `verified erased`. For such an id the command does not look for a copy of the text in a tag or inside a longer text of another record. It now says what it found under this id, such as entries of the operation log after a plain `omega memory delete`, or that it found nothing, and that a copy in another record may not show. The exit status and the fields of `--json` and of the receipt stay as they were. A script that looks for the words `verified erased` can read `receipt.verified` and `receipt.found` from `--json` instead.
