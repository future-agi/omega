---
"@omega/cli": patch
---

Fixed: the chat no longer reports a file as written when the write failed. After an edit whose text was not found, or a file write that the tool refused, the turn still ended with `Files written and checked:` and the name of that file, and the `completionFileCheck.written` field of `--json` named it too. Both now name only files whose write succeeded, and leave out a write of the content the file already had. A file that a shell command writes is named when it changed during the turn, also when the command failed or ran out of time after the write. The note under displayed code no longer counts a failed edit as an applied change.
