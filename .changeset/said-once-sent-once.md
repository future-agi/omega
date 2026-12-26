---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a chat sends what stands in it only once. Memory also keeps the messages, the answers and a note on each turn, and some of that went along again before a new message, although the model could read it in the chat. Now it is left out as long as the conversation has it. It comes back when it does not: after a `/compact`, after a restart without the chat, in a long chat with a small model, and in your other chats. What a note says beyond the messages, such as the error of a step, still goes along. What you had Omega remember is recalled as before, also when a message holds the same words. After `/new`, the answers of the chat before are no longer put before your messages as earlier turns.

For agents built on `@omega/core`: `embodiment` recalls a turn once the request no longer holds its messages.
