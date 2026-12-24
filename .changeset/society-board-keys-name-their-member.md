---
"@omega/cli": patch
---

Fixed: on the society board, pause, steer and stop act on the member that the keys selected, also when several keys arrive together or members move or end in between. Stop asks a question that names the member and its task. A `y` confirms it once the question has been on the screen for a moment; in a window too small to show the question, the board asks for a taller one right away. Text that arrives together with an Esc is not taken for keys of the board. The question is cancelled when that member ends or changes task. The question form of an MCP server submits what was typed when Enter arrives together with the text. A form that Enter can accept as it came, with no fields or only optional or preset ones, is accepted once it has been on the screen for a moment. A pasted block with line breaks fills the field and leaves the form open. Esc and Ctrl-C cancel the form and Ctrl-D declines it, also when an Enter arrives together with them.
