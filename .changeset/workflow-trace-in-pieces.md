---
"@omega/core": patch
---

Fixed: a workflow's trace that is sent in several pieces, or flushed before the workflow ends, ends up with one top span with the real end. The trace is sent when the workflow ends or pauses. While it waits on a long step the trace is held, up to the age limit. If a piece went out earlier, the last piece sends the top span again under the same id, finished. Over OTLP the start is kept for four times the age limit (20 minutes by default), as for an agent run: the top span of a longer workflow stays unfinished. In Future AGI, all pieces of one workflow's trace go to the same project.

Upgrade: nothing to do. With `OMEGA_OTEL_FLUSH_MS` you could see the first spans of a long workflow while it ran. They now arrive when it ends, or at `OMEGA_OTEL_MAX_TRACE_AGE_MS` (five minutes by default). Under a caller's trace, Future AGI gets the whole workflow in one delivery at its end, split only at the 8 MB body limit (`maxBodyBytes`), instead of one for each agent run. A custom `encodeTrace` is likewise called once, at the workflow's end.
