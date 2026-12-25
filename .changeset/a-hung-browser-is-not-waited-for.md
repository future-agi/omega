---
"@omega/browser-tools-provider": patch
"@omega/cli": patch
---

Fixed: a browser that hangs no longer holds up what comes after it. When the main process of Chromium did not answer, `close()` and `shutdown()` of the browser tools waited without end, and so did every later use. They now wait a few seconds, end the browser process that Omega started, with its children, and go on; the next use starts a new browser. A browser that Omega is only attached to is disconnected and keeps running. When a login state could not be read from such a browser, `shutdown()` ends with an error that says so. In `omega chat`, Esc and leaving the chat do not wait for it either: in line mode one Ctrl+C used to leave the chat hanging.
