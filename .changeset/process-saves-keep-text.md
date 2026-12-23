---
"@omega/core": patch
---

Fixed: a server that has recorded many model answers does less work for each new one. The process stores keep the text of what has not changed and make only the text of the new event; the SQLite store also writes only the rows that changed, and the PostgreSQL store sends the record once instead of making its text twice. With 40 chats and 10,000 answers in the record, one more answer took 246 ms with SQLite and 65 ms with PostgreSQL on our test machine, and takes 49 ms and 6 ms. With the process file it takes 23 ms, nearly all of it the disk: the file is still written whole, so that 1.9.0 can read it.

Upgrade: nothing to do. In `@omega/core`, a process store needs about as much more memory as its saved record is long (4.7 MB for 10,000 answers).
