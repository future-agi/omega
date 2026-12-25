---
"@omega/cli": patch
---

Fixed: `omega update` waits when another update is running and then goes on, if that one did not install the new version. Before, it stopped with an error. That could happen when you closed a chat and typed `omega update` a few seconds later, because the update in the background had just started.
