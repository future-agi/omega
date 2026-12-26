---
"@omega/cli": patch
---

Changed: when a piece of work was one step, such as a command, a listing or a file that was read, Ctrl+O opens that step at once with all of its output, and Ctrl+O closes it again. The row under the work says "Ctrl+O opens it", but until now the list of all steps came first. Esc leads to that list.
