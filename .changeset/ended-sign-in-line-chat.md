---
"@omega/cli": patch
---

Fixed: the line chat (`omega chat --no-tui`) asks the same when your provider has ended your sign-in, refuses your key, or your plan is used up. You answer with a number that you type once the question is there; what you had typed before stays a message. Sign in again or go on with another provider, and it is sent; choose not now, and it goes back to the input line and nothing is sent. "Sign in again" runs `omega login` and then goes on with the same conversation.
