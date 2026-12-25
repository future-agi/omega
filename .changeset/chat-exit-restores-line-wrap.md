---
"@omega/cli": patch
---

Fixed: when a signal ended the full-screen chat in the middle of a frame on a slow terminal, or Ctrl-Z or the editor came in there, the terminal could be left with its line wrapping off, so long lines in the shell were cut at the edge. Every way out of the chat now switches it on again.
