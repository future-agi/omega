---
"@omega/studio-ui": patch
---

Fixed: earlier inputs (Ctrl or ⌘ with the up arrow, and "Recent inputs") are offered only in the project they were sent in. Two projects on the same port whose agents share a name offered each other's inputs. The inputs kept before this version are not offered any more, because nothing says which project they came from.
