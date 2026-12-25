---
"@omega/cli": patch
---

Fixed: Ctrl+C while the line chat (`omega chat --no-tui`) waits for your browser, after you chose "Sign in again", ends the sign-in and not the chat. The question comes back, and your message is still there.
