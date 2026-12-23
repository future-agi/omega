---
"@omega/core": patch
---

Fixed: recording what an agent spent (and every other change to a process) no longer copies all processes with all their events before it saves them. With 10,000 model answers in the record, one more took 65 ms on our test machine and takes 28 ms with the process file. The file, SQLite and PostgreSQL stores read the records of the process table directly; the saved format stays the same, and 1.9.0 reads it. A snapshot store of your own still gets copies it can keep or edit.
Also fixed: when a program used the same `metadata` object for several calls of a durable process kernel, all recorded events showed its newest content. Each event now keeps what it was given.

Upgrade: nothing to do. In `@omega/core`, the record that `spawn` of a durable process kernel returns holds a copy of the `metadata` and `memoryScopeRef` you passed, not the same object.
