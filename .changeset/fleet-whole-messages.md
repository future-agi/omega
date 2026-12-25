---
"@omega/sdk": patch
"@omega/agent-server": patch
---

Fixed: the text events of a run bring every message of the agent to its end. A server may send the last words of a message, or all of a short one, only with the whole message, so a program that put the text events together could miss them. `stream()` of `FleetClient` in `@omega/sdk` and in the Python client now adds that text as one more `message_delta` event just before the `message_complete` event. It knows such text by its words, so when two messages begin with the same words, some of these can in rare cases be missing or come twice: take the answer from the run, with `getRun` or `get_run`.
