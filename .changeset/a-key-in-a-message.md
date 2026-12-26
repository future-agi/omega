---
"@omega/cli": patch
---

Fixed: an API key pasted into the message box of the full-screen chat was stored as typed in `chat-input-history.jsonl`, stayed whole on the screen and went to the model without a word. Enter now asks first when a message, the words behind a command or the words on a permission card hold a key: use it to sign in, send it as it is, or go back to the message. A key that you send on purpose is not asked about again in that chat. A line or an unsent draft with a key in it is no longer stored, and lines with one that an earlier version stored are taken out when a chat starts; the other lines stay. The screen and the saved chat show only the beginning and the end of a key, `sk-ant-…9f2c`, also for chats in line mode and with `-p`, which do not ask.
