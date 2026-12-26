---
"@omega/studio-ui": patch
---

Fixed: in Omega Studio, Settings for a node no longer saves a model that has no key when you press Save before the page has read which keys are there. It waits for that list, and then says which provider needs a key.
