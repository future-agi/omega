---
"@omega/cli": patch
---

Fixed: in a chat on Claude that names no model, or uses `--model auto`, Omega put a changing hint before the conversation while the model worked with tools. So Anthropic's cache covered only part of it, and after every tool call more of it was billed again or taken from your Claude plan. Since 1.10.0. A chat that names its model was not affected.

Upgrade: nothing to do. If you stay on an earlier version, name the model: `omega chat --model anthropic/claude-opus-5-6`, or `/model claude-opus-5-6` in the chat.
