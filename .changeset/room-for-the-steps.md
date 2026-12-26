---
"@omega/core": patch
---

Fixed: when a long run came near the end of the model's window, the cut could take out every step at once and the model began its work again, because the system prompt, the conversation and the tools fill most of a small window by themselves. The steps keep a third of the room beside them now.
