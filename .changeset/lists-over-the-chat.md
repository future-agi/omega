---
"@omega/cli": patch
---

Fixed: the input line keeps its place when you open and close a list in the full-screen chat, such as the commands with `/`, files with `@`, all steps with Ctrl+O or the whole conversation with Ctrl+T. The list stands over the last rows of the chat while it is open, and they are there again when it closes. Before, a list pushed the chat up, and the input line stayed up to 14 rows higher afterwards.
