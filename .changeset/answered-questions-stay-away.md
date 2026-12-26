---
"@omega/cli": patch
---

Fixed: in tmux, a question that you have answered no longer stands in the full-screen chat again when you make the window larger. In a small window the first rows of a question go above its top, and a larger window brought them back, with keys that did nothing any more. Dragging the edge of the window while an answer came in left more such rows between the lines of the answer, and sometimes took lines of the chat with them. Omega now writes that part of the chat again without the old rows, and with the lines.
