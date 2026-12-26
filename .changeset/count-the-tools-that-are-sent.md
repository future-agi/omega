---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: with a model that reads little at once, for example on your own computer, a long message in the chat cut away its own steps too early, or ended although the model still had room. The chat has many tools and shows the model only the ones it needs; the check of the window counted all of them. It counts the ones that are sent now.
