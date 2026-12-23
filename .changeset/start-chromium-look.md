---
"@omega/cli": patch
---

Fixed: `omega chat` starts faster. It loaded all of Playwright only to see whether Chromium is installed. It now looks in the usual places first and loads Playwright only when that does not settle it. Which browser tools are offered does not change.
