---
"@omega/cli": patch
---

Changed: `POST /studio/v1/runs/{runId}/resume` without an answer is refused with 409 when a Python LangGraph run waits at a question, as Continue is, with the IDs of the open questions in its `details`; nothing runs. A run that waits at a compiled breakpoint goes on with it, as before.

Upgrade: if a program of yours calls this address for a run that waits at a question, send the answer with it: `{ "checkpointId": "...", "command": { "resume": <the answer> } }`. For a run that waits at a breakpoint there is nothing to change: it still goes on without an answer.
