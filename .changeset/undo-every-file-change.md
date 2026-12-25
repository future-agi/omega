---
"@omega/cli": patch
---

Changed: `/undo` takes back everything Omega's file tools changed for your last message: files written, edited, moved or deleted, byte for byte and in every permission mode. After a `file_write` it took back only the newest file. For more than one file it first asks in one line, such as "6 files of your last message: 4 changed, 1 new, 1 deleted. Take back?", with Enter for yes and Esc for no. One file of the last message comes back without a question. The next `/undo` goes one message further back and names that message. `/redo` brings all of it back in one step.

A file that changed since stays as it is; `/undo` names it and asks whether to take it back too, after keeping a copy. A file that you deleted since stays deleted in the same way: `/undo` names it, and `2` brings it back. What a shell command did, such as `npm install`, cannot be taken back, and `/undo` says so. For files that a command changed it points to `/rewind --files`. After a change through a link it puts back the file behind the link. It names a folder, a deleted or moved link, a file outside the workspace or in `.git`, and a file larger than 64 MB, and says why it cannot bring it back. It keeps up to 64 MB of old content while the chat is open, so it can no longer bring back the oldest changes of a long chat with large files.

In line mode `/undo` and `/redo` work the same way for a person at the terminal. In a script (`--json`, or lines from a pipe) they ask nothing and take back one change at a time, as before, but now every change of the file tools, not only a `file_write` that went through the approval step.

Changed: the approval card of a delete says whether `/undo` can bring the file back; it always said that a delete is irreversible. In the full-screen chat, `/undo --force` puts the whole old file back; where the chat had only a text diff, it took out only the lines of the edit.
