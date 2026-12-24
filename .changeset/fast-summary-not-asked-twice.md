---
"@omega/cli": patch
---

Fixed: with a fast model set for summaries (`compaction.fastModel`), a summary request to it that fails through the Future AGI gateway is no longer followed by one to the chat's model if the first may have reached the model. You could pay for both. The conversation stays whole: the chat makes room after your next message, and a typed `/compact` tells you to type it again; both then use the chat's model. When the gateway says that nothing was sent, or when the connection was refused, the chat's model is still asked at once.
