---
"@omega/cli": patch
---

Fixed: `--model auto` and `/model auto` no longer send a short question to a model that makes pictures, video or speech. Before, a chat on an xAI key sent "hello" to `grok-imagine-video-1.5-lite`, because its name sounds like a fast model.
