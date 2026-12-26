---
"@omega/cli": patch
---

Fixed: the line chat (`omega chat --no-tui`) says that a page could not be opened, and why. It wrote "web_fetch ok" under a page that `web_fetch` refused or could not load.
