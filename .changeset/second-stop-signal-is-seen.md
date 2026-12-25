---
"@omega/cli": patch
---

Fixed: a second Ctrl-C or SIGTERM that arrives just as the last running command has ended now ends a stopping `omega web` or `omega gateway` at once. Now and then it was missed, and the server took some seconds more to end by itself.
