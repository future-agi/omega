---
"@omega/browser-tools-provider": minor
"@omega/cli": patch
---

Fixed: after Esc during a browser call, such as a page that loads slowly, every later browser call in the same chat failed with "Target page, context or browser has been closed". The browser now goes on in a new tab, with the same logins and the same rules.
