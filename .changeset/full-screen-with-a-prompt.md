---
"@omega/cli": patch
---

Fixed: `omega chat --tui "<prompt>"` at a terminal opens the full-screen chat and sends the prompt there. Before, the screen opened and the prompt was lost. With `--attach`, the prompt and its file are answered in the terminal, and `--tui --attach <file>` without a prompt opens line mode with the file.
