---
"@omega/cli": patch
---

Fixed: `omega chat` sends the text that was pasted into each line, also when several pastes have the same number of lines. A paste from an earlier line comes back only when that line is recalled, with Up, Ctrl+R, a double Esc or an edit of an earlier turn, and each line brings its own. Undo, a cut that is put back, and a paste that is expanded and collapsed again keep their own text too.
