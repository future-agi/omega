---
"@omega/cli": patch
---

Fixed: when the last save of a chat failed, for example on a full disk, the chat tries once more when it closes. The line on exit is printed after that try, so it no longer says that messages are missing when all of them are saved, and it says how many of your messages are not saved.
