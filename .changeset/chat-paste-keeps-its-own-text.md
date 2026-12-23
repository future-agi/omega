---
"@omega/cli": patch
---

Fixed: `omega chat` sends the text that was pasted into each line, also when several pastes have the same number of lines or characters. A paste from an earlier line comes back only when that line is recalled, with Up, Ctrl+R or a double Esc, and each line brings its own. Undo and a cut that is put back keep their own text too.
