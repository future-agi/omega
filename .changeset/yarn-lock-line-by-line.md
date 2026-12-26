---
"@omega/cli": patch
---

Fixed: the check who installed Omega reads a project's `yarn.lock` line by line, so an unusual or very large file no longer slows down `omega update` and the look for a new version.
