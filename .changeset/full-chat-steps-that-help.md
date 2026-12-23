---
"@omega/cli": patch
---

Fixed: when a chat is too long for the model, Omega advised to send a shorter message, which did not help: the refused message stays in the chat and is sent again. It now names what helps: `/compact` for a long chat, `/rewind` to take back a message that is too long, or `/new`.
