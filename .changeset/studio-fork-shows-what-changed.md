---
"@omega/cli": patch
"@omega/studio-ui": patch
---

Fixed: in Studio, Edit state always shows what your fork changed after you press Fork from here, with Continue and Open run below it. When the new run reached the page before the server's answer, that page was skipped and the run opened at once.
