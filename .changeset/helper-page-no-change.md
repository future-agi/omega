---
"@omega/cli": patch
---

Fixed: a web page that a helper reads while it works in a checkout of its own no longer counts as a change of that helper. The page was listed among its changed files, went into its patch, and kept a checkout in which nothing else had changed.
