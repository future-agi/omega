---
"@omega/cli": patch
---

Fixed: `omega chat` hides the path of a credential file in tool output and error text when it is written the Windows way (`C:\Users\me\.ssh\id_rsa`), as it does for `~/.ssh/id_rsa`.
