---
"@omega/studio-ui": patch
---

Fixed: every place where Studio asks for a key has the **Show** and **Hide** button in or beside the field: the card you see when the page opens without a key, **Add a model**, switching an agent off the offline echo model, and **Open a deployment chat**. They had none, so a pasted link, token or key could not be checked by eye. On a phone the key field of **Add a model** is 44 pixels high and no longer runs past the sheet's edge.
