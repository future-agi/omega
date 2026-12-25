---
"@omega/cli": patch
---

Fixed: `omega fleet invoke --stream` prints the whole answer, once. The live text that a server sends can stop before the last words, and the command printed only that, so the end of an answer was missing and nothing said so. It now adds what is missing when the finished message arrives.

Upgrade: a script that reads the plain text of `omega fleet invoke --stream` gets more of it: the end of an answer and whole messages that were missing before. Each message now begins on a new line. When the finished text differs from the live text, it is printed whole after it. `--json` prints the same events as before.
