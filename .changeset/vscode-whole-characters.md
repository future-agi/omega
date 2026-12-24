---
"@omega/cli": patch
---

Fixed: in the VS Code and Cursor extension, accented letters, Chinese or Japanese characters and emoji are whole when the text of an answer or of an approval question arrives in pieces. Before, such a character could turn into `�`.
