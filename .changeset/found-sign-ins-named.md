---
"@omega/cli": patch
---

Added: `omega` without a command and `omega doctor` name a sign-in of another tool that is on this machine and not used yet, for example `ChatGPT (Codex)`. Only the kind of sign-in is named; the file is not opened. `omega` does so in a terminal only, when nothing is connected, and then shows `omega chat` as the one step to start. `omega doctor` adds a line below "none connected". `omega doctor --json` and the output of `omega` to a file or a pipe stay the same.
