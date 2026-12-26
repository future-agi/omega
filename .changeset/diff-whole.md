---
"@omega/cli": patch
---

Fixed: `/diff` in the full-screen chat shows every changed line when they fit your window. A larger diff opens over the chat: the changed files with their counts, below them the first changed lines of the chosen file, and Enter opens the whole file. Long lines go on in the next row, nothing of them is cut off. Before, two changed files already showed as little as one line each, and nothing said how to see the rest. File names in Hindi, Chinese and other scripts are readable in it.
