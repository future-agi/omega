---
"@omega/cli": patch
---

Fixed: a provider you choose in `omega chat` while the chat is still starting now answers your first message. Before, on a slow or busy machine, a quick Enter on "quick setup" could end in "Unknown model provider" or leave the chat on the offline echo although setup said it was complete.
