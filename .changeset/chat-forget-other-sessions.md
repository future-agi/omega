---
"@omega/cli": patch
---

Fixed: in chat, `/forget` also erases the copies of a fact that earlier sessions of the same project stored, so a fact it reports erased is no longer still found by `/recall` in those sessions.
