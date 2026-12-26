---
"@omega/cli": patch
---

Fixed: in line mode, `/undo` takes back every change that Omega's file tools made in this chat, in every permission mode: `file_write`, `edit_file`, `file_delete` and `file_move`, one change at a time. It knew only a `file_write` that went through the approval step, and said "Nothing to undo" after any other change. The full-screen chat uses the same saved content now and no longer a text diff, so deleted and moved files, files that Git ignores and files that are not UTF-8 come back byte for byte there too. `/redo` brings the changes back. A file that changed since stays as it is and is named; `--force` keeps a copy of it first.

`/undo` does not know what a shell command or a background lane changed, and says so when it has nothing left. After a change through a link it puts back the file behind the link, and names that file. It names a folder, a deleted or moved link, a file outside the workspace or in `.git`, and a file larger than 64 MB, and says why it cannot bring it back. It keeps up to 64 MB of old content while the chat is open, so it can no longer bring back the oldest changes of a long chat with large files. The approval card of a delete now says whether `/undo` can bring the file back; it always said that a delete is irreversible.

Changed: in the full-screen chat, `/undo` after a `file_write` takes back all file changes of the last reply, as its menu says and as it already did after an `edit_file`. The answer names the files, and `/redo` brings all of them back in one step. `/undo --force` there puts the whole old file back; where the chat had only a text diff, it took out only the lines of the edit.
