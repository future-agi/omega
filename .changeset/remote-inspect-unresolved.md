---
"@omega/core": patch
---

Fixed: `inspectCommand` of a remote sandbox now lists in `unresolved` the parts of a command line that its checks could not read, such as a program named by a variable or an `eval`, as the Docker sandbox does. To have such a line refused, use `commandAllowlist`.
