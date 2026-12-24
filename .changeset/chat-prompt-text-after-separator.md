---
"@omega/cli": patch
---

Fixed: `omega chat -- <text>` sends the text also when it spells a flag, such as `omega chat -- --workspace=x`. It was read as that flag, and the chat did not start.
