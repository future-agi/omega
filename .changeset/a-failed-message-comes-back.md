---
"@omega/cli": patch
---

Fixed: when a message failed before an answer began, because there was no network, a limit was reached or the key was not accepted, it was gone from the message box, although Omega said to send it again. It now comes back into the box, whatever the reason, and Omega says so under the reason. A command that was sent comes back as the command.
