---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a chat knows what it did for your earlier messages. "Write to every customer" after "write to the first twelve" leaves out those twelve, also after `/compact`, after a stop, and in a chat that was opened again. The model gets one short list of these steps, at most 2,400 characters; of the older ones it gets the number. A step that failed is not in it as done, and the list of a message that you stopped no longer calls one finished whose answer says that it failed. After `/forget`, only the number of these steps stays; of a message that you stopped, the names of its tools, how each step ended and which files it read.
