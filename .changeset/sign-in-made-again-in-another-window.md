---
"@omega/cli": patch
---

Fixed: a lost connection, a time-out or a sign-in server in trouble no longer counts as the end of your sign-in. The chat says that it could not renew the sign-in just now, and saves nothing about it. When you signed in again in another window, a chat that still had the old sign-in goes on with the new one and sends your message with it.
