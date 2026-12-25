---
"@omega/memory": minor
"@omega/core": minor
"@omega/agent-server": patch
"@omega/cli": patch
---

Changed: a forget removes the text of a memory from the record and from the store's change history, and its answer says what was confirmed. This holds for the MCP tool `omega_forget` (`omega memory mcp`), `SupermemoryCompat.forget` and `forgetAll`, `CogneeCompat.prune`, `ActionEpisodeLedger.eraseEpisode`, and `DELETE /v1/memories` of a server started with `omegaMemoryStore`.

- `erased` is `true` only when the record and its text in the change history are confirmed gone. When something is left, `erased` is `false`, `recordDeleted` tells whether the record itself is gone, and `reason` says what is left. `forgetAll` and `prune` name such memories one by one in `unfinished`.
- `verified` is new in these answers: `true` when, in addition, no remote copy and no other stored memory of the same owner is known to hold the text. When it is `false`, `reason` says why.
- Forgetting an id again finishes an earlier forget, also one made with an older version, and asks a remote copy again that did not confirm. Run it once for memories that were forgotten before this version and must not stay in the history. It does not help while something else still holds the text: `reason` names that.
- `eraseEpisode` answers `true` only when the erase is confirmed.
- `DELETE /v1/memories` answers as before when the erase is confirmed. Otherwise, also while another connection keeps old rows in the server's database log, the answer has `erased: false` and `unfinished`, and the same request can be sent again.
- `eraseOwnedMemories` is new in `@future-agi/omega-memory`, with its types `OwnedMemoryErasure`, `MemoryErasureUnfinished` and `MemoryCopyLeft`: the one function behind all of these.

Upgrade: `cryptographicErasure` in the answers of `omega_forget`, `forget`, `forgetAll` and `prune` is now always `false`, and its type is `boolean`. The word means that data became unreadable because its key was destroyed, and an erase destroys no key: it removes the text. A program that tests this field must test `erased` and `verified` instead; for `prune`, test `verified` and `unfinished`.
