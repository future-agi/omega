---
"@omega/core": patch
---

Fixed: a server that has recorded many model answers does less work for each new one. The process stores keep the text of what has not changed and make only the text of the new event and of free-form `metadata`; the SQLite store also writes only the rows that changed, and the PostgreSQL store makes the text of a record once instead of twice. With 40 chats and 10,000 answers in the record, one more answer took 61 ms with the process file, 265 ms with SQLite and 73 ms with PostgreSQL on our test machine, and takes 14 ms, 47 ms and 9 ms. When one agent holds all 10,000 answers, the gain is smaller with SQLite (from 250 to 95 ms) and small with PostgreSQL (from 300 to about 250 ms), because the whole record of that agent is still sent each time. The process file is still written whole, so that 1.9.0 can read it.

Upgrade: nothing to do. An edit made in place to the free-form `metadata` of a process or an event is still saved with the next save, as in 1.9.0; only a changed `sourceId` or `delta` of a charge that is already recorded is not. In `@omega/core`, the file and SQLite stores need about as much more memory as the saved record is long (5 MB for 10,000 answers, up to twice that with text outside Latin script); the PostgreSQL store needs about as much as before.
