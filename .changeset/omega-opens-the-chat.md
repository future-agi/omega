---
"@omega/cli": patch
---

Changed: `omega` alone opens the chat for a person at a terminal, `omega "fix the failing test"` opens it and sends the message (a text with an API key in it, and the name of a file or folder that is here, are never sent), and the flags of the chat need no `chat`: `omega --continue`, `omega --resume`, `omega --model <id>`, `omega -p "<question>"`. In a pipe, a script and CI `omega` prints what it printed. A chat asks how to connect a model only while none is set up, where it used to ask at the start of every new folder, and the question about a key found in the environment has two lines to choose from.
