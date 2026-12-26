---
"@omega/cli": patch
---

Fixed: `omega auth status` no longer stops with "Cannot read properties of null" when the providers file (`providers.json`) holds an empty entry. It skips the entry and lists the others.
