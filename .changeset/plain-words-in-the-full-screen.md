---
"@omega/cli": patch
---

Fixed: the full-screen chat no longer shows notes meant for the model or for support. A call of one of Omega's own tools (status, planning, background work, tool search) is one line that says what it does, how it ended and how long it took, a failed message shows the cause and the next step without a diagnosis row and code, and a line about an earlier plan is no longer drawn under a later message that failed or was stopped. `/verbose` still shows all of it, and what scripts read (`-p`, `--json`, exit codes) is unchanged.
