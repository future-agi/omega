---
"@omega/core": patch
---

Fixed: recording what an agent spent (and every other change to a process) no longer copies all processes with all their events before it saves them. The file, SQLite and PostgreSQL stores read the records of the process table directly; the saved format stays the same, and 1.9.0 reads it. A snapshot store of your own still gets copies it can keep, edit or freeze.
Also fixed: when a program used the same `metadata` object for several calls of a durable process kernel, all recorded events showed its newest content. Each event now keeps what it was given.

Upgrade: nothing to do, unless your program edits a `metadata` object after it gave it to `start`, `heartbeat` or another call on a running process, and expects the recorded event to change with it. In `@omega/core`, a durable process kernel now keeps a copy for the event; edit the `metadata` of the event itself instead (`kernel.getEvents(id)`), which is saved with the next save.
