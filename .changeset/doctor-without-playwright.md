---
"@omega/cli": patch
"@omega/browser-tools-provider": patch
---

Changed: `omega doctor` no longer loads Playwright to say whether the browser tools are ready, when the installed Playwright is unchanged. It prints the same and takes about a quarter of a second less.
