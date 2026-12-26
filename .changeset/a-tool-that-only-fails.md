---
"@omega/core": patch
---

Fixed: with `toolSkill`, a tool whose results say `ok: false` counted as one that worked, so after some failed web searches the model was told that the search is reliable. Such a result counts as a failure now.
