---
"@omega/cli": patch
---

Fixed: right after the full-screen chat opens, Enter runs the command you typed in full. The menu could appear a moment before the chat knew the names it does not offer, and in that moment `/next` ran `/now`.
