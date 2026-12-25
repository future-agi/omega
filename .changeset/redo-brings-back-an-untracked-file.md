---
"@omega/cli": patch
---

Fixed: `/redo` after `/rewind` also puts back a file that git did not track when the chat began and that `/rewind` removed. Before, `/redo` reported success and the file stayed away.
