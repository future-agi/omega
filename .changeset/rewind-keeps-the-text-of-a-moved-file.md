---
"@omega/cli": patch
---

Fixed: `/rewind` no longer loses the text of a file that was moved, by you or by a command, onto a path that `/rewind` removes or changes back. If no other file would have that text, a file that would be removed stays, and one that would be replaced is first copied to `.omega/undo-copies`. `/rewind` names each of them.
