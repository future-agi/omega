---
"@omega/core": patch
---

Fixed: recording what an agent spent (and every other change to a process) no longer copies all processes with all their events before it saves them. The file, SQLite and PostgreSQL stores read the records of the process table directly; the saved format stays the same, and 1.9.0 reads it. A snapshot store of your own still gets copies, made at each save, which it can keep, edit or freeze; that is also so for one that passes them on to a built-in store, and it is as fast as before.
Also fixed: when a program used the same `metadata` object for several calls of a durable process kernel, all recorded events showed its newest content. Each event now keeps what it was given.

Upgrade: nothing to do, unless your program edits a `metadata` object after it gave it to `start`, `heartbeat` or another call on a running process, and expects the recorded event to change with it. In `@omega/core`, a durable process kernel now keeps a copy for the event; give what changed later to the next call, such as `heartbeat`.
