---
"@omega/cli": patch
---

Fixed: in line mode (`omega chat --no-tui`), Ctrl-C now stops the running answer, `!` command or slash command (`/compact`, for example) and returns to the prompt. It used to do nothing until the answer finished and then end the chat. At an idle prompt Ctrl-C still ends the chat with exit status 0 and prints how to resume it, so `omega chat --no-tui && next` goes on. Pressing Ctrl-C twice while a `!` command runs stops the command and then ends the chat with status 0; before, a quick second press could give 130. One interrupt signal from outside (`kill -INT`) while a `!` command runs now stops the command and leaves the chat open, as during an answer; a second one ends the chat with 130.
