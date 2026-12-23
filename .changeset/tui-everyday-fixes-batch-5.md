---
"@omega/cli": minor
"@omega/core": minor
"@omega/memory": minor
"@omega/gateway": minor
"@omega/agent-server": minor
---

Added: tool time limits per tool and a hard ceiling. The runtime, app and agent options take `toolTimeoutMsByTool`, `toolMaxTimeoutMs` and `toolMaxTimeoutMsByTool`; `ToolRegistry` takes `toolMaxTimeoutMs`, and one call takes `maxTimeoutMs` and `timeoutSource`. A call stopped by a configured limit names that setting. `omega chat` reads `chat.toolTimeoutMs`, `chat.toolMaxTimeoutMs`, the MCP timeout settings and their flags, and sets no limit when none is configured.

Added: the Telegram poller bounds each poll, retries a refused reply chunk (`retry`), reports a failed delivery (`onDeliveryError`) and reports its health with `getStatus()`. ACP sessions can be forked and rewound. Living-memory reconciliation can be limited to given episodes (`episodeIds`).

Added: `/sessions prune` shows which old saved chats are over the limits, and `/sessions prune confirm` removes them. A launch removes none unless you set `OMEGA_CHAT_SESSION_MAX_AGE_DAYS`, `OMEGA_CHAT_SESSION_MAX_COUNT` or `OMEGA_CHAT_SESSION_MAX_BYTES`; it then applies only the limits you set and says how many sessions it removed. It keeps a session that is open in another running chat.

Added: `omega sessions rm <session-id> --confirm` erases one saved chat; `--user <id>` says whose, when several users have one of that name. Files uploaded in a chat are kept across its sessions, and `/artifacts` lists and deletes them.

Added: `eraseMemoryRecords(store, ids)` erases many memory records with their links and their operation-log text; a `FileMemoryStore` does it in one write of its file.

Fixed: everyday problems in the `omega chat` TUI and CLI: model switches that are session-only, durable input history that respects incognito and deletes the selected entry, a session-picker delete that a held key cannot confirm, a prompt queued after `/new` or `/delete` that is saved with the chat that goes on, a chat that saves itself again when a session limit removed its record while it ran, and stays deleted when somebody deleted it from another window, an exit line that claims a saved session only when there is one, a receipt that says when deleted prompts are still in the prompt history, an `/ingest` that an incognito chat refuses before it reads the file, routed memory backends that a project can set only under `.omega/`, in a trusted directory and when you set none, and never with an embedder from a cloned repository, a managed task that survives a quiet approval wait, an ACP history that never sends an empty turn, an `omega memory erase` that covers every default store and calls a record verified only when none of them holds its text, and that, like `omega memory delete --erase`, `/forget` and the chat's `forget` tool, also deletes the original PDF, image or recording `/ingest` and `omega memory ingest` saved, or keeps it when another memory may still use it and then reads not verified, and the copy of a remembered fact in the shared brain, a `/forget` that erases exactly the facts it showed, a `/delete --all` that deletes nothing when a saved session cannot be read and names what is left, a deleted session whose prompts leave the prompt history after a compaction too, while a session of the same name in another folder or of another user keeps its prompts and its unsent message, a delete that also names the uploaded files it leaves and says how to remove what stays, saved sessions without the memory brief of the turn, and `/failover` listed with the other commands. An `omega memory erase` writes each memory file once for all the records it erases.

Upgrade: a custom `TelegramPoller` implementation must add `getStatus()`, which returns `{ running, consecutiveFailures, lastSuccessfulPollAt? }`. Code that only calls `createTelegramPoller` changes nothing. A one-shot `omega chat` whose completion check did not pass before the verify budget ran out prints "Not verified" and exits non-zero, so a script that reads the exit status now sees it.
