---
"@omega/cli": patch
---

Fixed: the line "not saved to project memory" gave the reason "the project is busy" when the path of the project had "lock", "lease" or "busy" in it (a folder called `blockchain`), whatever the real reason was. The reason now comes from the kind of the error, not from words in a path. Upgrade: nothing to do.
