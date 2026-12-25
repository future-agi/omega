---
"@omega/memory": patch
"@omega/cli": patch
---

Fixed: Omega no longer stands still while a dream works through many memories, with `/dream` in a chat or on a schedule in `omega serve`. With 10,000 memories of chats it read no key and answered no request for over a minute on a busy machine. The same dream now takes about 15 seconds there, and Omega does other work meanwhile. What a dream does is the same. A memory that somebody erases while a dream runs is also no longer in the receipt that `runDreamCycle` returns; the saved receipt did not have it before either.
