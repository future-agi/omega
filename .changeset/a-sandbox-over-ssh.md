---
"@omega/core": minor
---

Added: `createSshSandbox("ssh://user@host/folder")`, a sandbox on another machine over ssh. Every command passes the same checks as in the other sandboxes first, the command and its variables stand in no process list, and a stopped command is ended there too.
