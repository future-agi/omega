---
"@omega/browser-tools-provider": patch
"@omega/cli": patch
---

Fixed: a browser that ends or hangs before its first page is open no longer holds up everything after it. When Chromium ended at a certain moment of its start, the call that waited for the page never came back, and every later use of the browser tools waited with it. Now that call fails as soon as the browser has ended, a new tab does the same, and the next use starts a new browser. A browser that Omega started and that opens no page within three minutes, as long as a launch may take, is ended.
