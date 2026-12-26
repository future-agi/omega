---
"@omega/cli": patch
---

Fixed: at a terminal, `omega chat --json` and a chat whose output goes into a file or a pipe say what they wait for when it takes long: after a minute and then every two minutes, for example "Still waiting for the command `npm run dev`, 3 minutes. It is stopped after 10 minutes." or "Still waiting for the model at 10.0.0.5:8000, 1 minute." The line goes to stderr, and only when that is the terminal itself.
