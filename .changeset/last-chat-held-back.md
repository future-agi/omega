---
"@omega/cli": patch
---

Fixed: when the last chat of a folder ran with a model on your own computer or server, a chat with another service is not given what was said there. Asked "What did we do here last time?", the model knew nothing of that chat and could make up a story from the files. It is now told that there was such a chat, when, and that it cannot know what was said, so that it can say so and name `/resume`, which opens it. Nothing from the chat goes along, and no address of your server.
