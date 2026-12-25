---
"@omega/core": patch
"@omega/cli": patch
---

Changed: on Linux, a sandbox with `confineShell: "auto"` refuses a command when the way to the socket in `SSH_AUTH_SOCK`, to a socket in `XDG_RUNTIME_DIR` or to one of your credential stores leads through a link that another user has in a folder like `/tmp`. The error names the link and says what to do: use the real path, or for the socket start Omega without it (`env -u SSH_AUTH_SOCK omega chat`). Other links in such folders stop nothing.
