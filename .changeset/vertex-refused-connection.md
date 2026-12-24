---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: a call to a `vertex:` model is tried again when its connection was refused before anything was sent, as on the other model routes.
