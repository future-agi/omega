---
"@omega/cli": patch
"@omega/hub": patch
---

Fixed: `omega hub check` refuses an entry's package.json with `bin`, or with a key that stands twice at one level, because package managers do not agree which one counts.
