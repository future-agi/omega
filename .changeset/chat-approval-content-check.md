---
"@omega/core": minor
"@omega/cli": patch
---

Added: `file_write` and `edit_file` take a `fileMutationGuard` option (`FileMutationGuard`), a host check run under the file's mutation lock just before the tool reads and writes the file. A returned reason refuses the call and nothing is written.

Fixed: in chat, an approved file edit is applied only to the content its diff card showed. When the file changed while the card was open, the tool writes nothing and says the file changed since you approved. `/undo` and `/redo` leave a file alone when it changed since the edit or the undo, the `/undo` snapshot of an approved write is taken under the file's lock and recorded only once the write landed, and in the TUI `/undo` and `/redo` walk the turn edits and the file writes in the order they happened.
