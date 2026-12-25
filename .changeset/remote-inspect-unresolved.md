---
"@omega/core": patch
---

Fixed: `inspectCommand` of a remote sandbox now lists in `unresolved` the parts of a command line that its checks could not read, such as a program named by a variable or an `eval`, as the Docker sandbox does. Before, the list was always empty, so code that asks a person before such a line could not know. What `run` does is unchanged: under `commandDenylist` alone it still sends such a line, because a deny list matches only the programs it can identify; `commandAllowlist` refuses it.
