---
"@omega/core": patch
---

Fixed: when older messages no longer fit the model's context window, the note that lists them quotes your own first line again for an agent with `recallPlacement: "turn"`. It quoted the opening tag of the recalled memory that stands in front of your message.

Upgrade: nothing to change.
