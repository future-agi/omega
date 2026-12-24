---
"@omega/cli": patch
---

Fixed: chat notifications no longer show key material. The desktop notification, the `notifyCommand` hook (its message and its `event` text) and Telegram now get the command, reply preview, task or prompt with keys, passwords and credentials in a URL masked, as the approval card masks them, and the text is masked before it is cut. On a `TERM=dumb` terminal, which prints escape sequences as text, a notification is the bell alone.
