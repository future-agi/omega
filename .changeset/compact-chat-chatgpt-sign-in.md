---
"@omega/cli": patch
---

Fixed: a long chat after signing in with ChatGPT can be compacted again. `/compact` and automatic compaction put an output limit on their summary request, which that service does not take, so nothing was ever summarized and the chat kept growing until the model's window was full.

Upgrade: nothing to do. Services that take an output limit still get the same one.
