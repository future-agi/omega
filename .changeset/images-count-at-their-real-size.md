---
"@omega/core": patch
---

Fixed: deciding when a conversation no longer fits counts an image at about the size providers bill (one token per 750 pixels, 4,784 at most, 1,600 when its size cannot be read). It used the worst case of the spend guards, 36,835 tokens for a 1280x800 screenshot and 73,800 for an image given by URL, so a few screenshots were enough to compact or cut a history that still fitted, and each cut lost the provider's cached prompt. `estimateContextTokens` and everything built on it use the new count. Spend budgets keep the worst case.
