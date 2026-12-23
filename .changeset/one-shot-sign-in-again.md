---
"@omega/cli": patch
---

Fixed: when a one-line `omega chat "..."` fails because an account sign-in has expired, the message now says to sign in again and names the command, for example `omega login xai --oauth`. It asked for an API key before.
