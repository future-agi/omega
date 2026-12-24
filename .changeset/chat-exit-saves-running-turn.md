---
"@omega/cli": patch
---

Fixed: closing the terminal, a `SIGTERM` or `/exit` while a turn runs now saves that turn. `omega chat --continue` shows the question and the reply so far, marked `[cut off: the chat closed before this turn finished]`. That holds when the window or tab is closed, the ssh connection drops or tmux ends, where the first write to the missing terminal used to end the process before anything was saved. Before, the chat printed "session saved" but the running turn was in no saved session, and on a signal the process ended before its shutdown had finished. The chat now exits with code 143 on `SIGTERM` and 129 on a hang-up, within the same 1.5 seconds, however it was started; a plain `omega chat` used to exit 0 on `SIGTERM`.
