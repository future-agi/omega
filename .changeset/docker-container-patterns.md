---
"@omega/core": patch
---

Fixed: in a `DockerSandbox`, `forbiddenNames` and `readOnlyNames` now apply to a command that names the workspace of the container by a shell pattern, as `forbiddenPaths` already did.

Upgrade: nothing to do for most policies. If a command in a container has to use a file that one of these lists names, take the name out of the list.
