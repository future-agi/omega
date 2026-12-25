---
"@omega/cli": patch
"@omega/browser-tools-provider": patch
---

Fixed: a `PLAYWRIGHT_BROWSERS_PATH` with `..` in it is read the way Playwright reads it, so an installed Chromium there is found. When Playwright is installed but does not load, the first page now fails with a sentence that says so and how to repair it.
