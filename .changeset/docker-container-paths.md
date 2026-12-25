---
"@omega/core": patch
---

Fixed: on a Windows host with the workspace in a folder, not a whole drive, a `DockerSandbox` also applies `forbiddenPaths`, `forbiddenNames`, `readOnlyNames` and `protectIgnoredPaths` to a path as the container writes it.

Upgrade: nothing to do for most policies. If a command in a container has to use a file that one of these lists names, take the file out of the list. If it has to write a file that Git ignores, turn `protectIgnoredPaths` off for that sandbox.
