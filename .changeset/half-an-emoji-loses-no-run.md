---
"@omega/core": patch
"@omega/memory": patch
"@omega/studio": patch
"@omega/cli": patch
---

Fixed: a finished run no longer ends as failed, without its answer, because a text was cut in the middle of an emoji. A long command, tool result, memory or summary that Omega shortens is now cut between whole characters, so a part can be one UTF-16 unit shorter than its limit. When a text still holds half an emoji, for example from a tool's own output, the PostgreSQL stores (threads, workflow runs, the work queue, process events, societies, workflow memory, vector search, the memory event log, and Studio runs with their events, interrupts and webhook notices) save U+FFFD in its place; before, PostgreSQL refused the whole record. Requests to a model provider do the same, because some providers answer such a text with HTTP 400. A key, id or namespace with half an emoji is still refused.

Upgrade: nothing to do. `PostgresWorkflowStore.put` from `@omega/core` stores a value with a lone surrogate, with U+FFFD in its place, where it threw a `TypeError`. The memory event log and the promotion ledger replace it before they hash an entry; entries already written keep their bytes and still verify.
