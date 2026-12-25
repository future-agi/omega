---
"@omega/cli": patch
---

Fixed: `omega hub` masks your Hub token in the errors, answers and response headers of the registry, as `omega runs` does for its server. This covers what `login`, `status`, `list`, `show`, `add`, `outdated` and `publish` print.
