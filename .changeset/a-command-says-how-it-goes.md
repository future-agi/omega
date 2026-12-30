---
"@omega/cli": patch
---

Changed: a running command says how it goes. With `/verbose` the line above the message box names the command, says for how long it runs and what it printed last, also when the command is long and the window narrow, and after 20 seconds without output it says "no output for 40s, still running" in a quiet tone. Without `/verbose`, several commands at once each show their own time and last line, a command that stops in the middle says how far it came, and a page or a web search that does not answer is named after 20 seconds. The time of a question to you is not counted as silence.
