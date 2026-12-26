---
"@omega/cli": patch
---

Fixed: on Windows, `omega chat` opens a folder without a question when a file it reads at the start, such as `AGENTS.md`, is a link into a Linux of WSL that is installed on this computer, or to one of its drives written as `\\localhost\C$`. It took both for another computer, and without a terminal the chat did not start.
