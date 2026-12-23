---
"@omega/cli": patch
"@omega/core": patch
---

Changed: files you pin in `omega chat` with `/add` or `/read-only` are now sent first in the conversation, ahead of everything chat rewrites from turn to turn, when one agent answers. While the files stay the same, each request starts with the same bytes as the one before it up to the end of the files, so a provider that caches the start of a request can reuse them; on Anthropic's own route a cache mark stands behind them. Before, they came after your message, behind the clock and the counters in the prompt, and could never be reused. A changed file is sent as it is now with the next turn. The files also stay in the request when a long turn leaves out its older messages, which used to drop them, and they are counted when older messages must make room, so a long chat with several large files no longer grows past the model's context window. A turn without pinned files sends the same request as before.

Upgrade: nothing to change. When one agent answers, your message no longer carries the text of the pinned files: `--backend echo`, which answers with your message, does not repeat them, and what chat remembers of your question holds no part of them. Recalled memory, memory blocks and the chat's own status lines move behind the files for such a turn; the model still gets all of them.
