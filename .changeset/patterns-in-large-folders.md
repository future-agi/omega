---
"@omega/core": patch
---

Fixed: a pattern such as `ls data/*.json`, or a name with `$$`, works in a folder with tens of thousands of files as in 1.9.0. The folder is read whole when few of its files match. When more than 20,000 match, Omega asks, and a script runs the line.

Upgrade: nothing to do. `@omega/core` has no changed exports.
