---
"@omega/cli": patch
"@omega/core": patch
"@omega/studio-protocol": patch
"@omega/agent-server": patch
"@omega/studio-ui": patch
---

Changed: every command that an error, a report or a hint names for you to copy holds an id only when it is one plain word. Any other id stands as a word in capitals, such as `RUN` or `RELEASE`, and you put yours in its place. This covers `omega runs steer`, `omega team add` on Studio's page, `omega trace get`, `omega agent-mailbox close`, `omega context …`, `omega release …`, `omega workflow resume` and `approve`, `omega memory dream rollback` and `omega memory delete`.

Fixed: a file or folder in such a command stands in quotes when it needs them, so a line such as `chmod 600 "my desk/key"` works.
