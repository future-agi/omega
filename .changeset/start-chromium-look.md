---
"@omega/cli": patch
---

Fixed: `omega chat` no longer loads all of Playwright at every start only to see whether Chromium is installed. It looks in the usual places first, and loads Playwright when those do not settle it or when the chat opens its first page. Which browser tools are offered does not change.
