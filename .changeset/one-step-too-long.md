---
"@omega/core": patch
---

Fixed: a message ended with "the model context is full" when one step alone was too long for the model's window: one long file, or many results at once. The model now gets the beginning and the end of each long result and how much is left out between them, and the work goes on.
