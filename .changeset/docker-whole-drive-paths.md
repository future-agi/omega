---
"@omega/core": patch
---

Fixed: a `DockerSandbox` also applies `forbiddenPaths`, `forbiddenNames`, `readOnlyNames` and `protectIgnoredPaths` to a path as the container writes it when the workspace is a whole drive on Windows, or a folder above the container's own path. Where such a path can mean two files, the refusal names the full path that means only one. On Windows, `forbiddenPaths` now recognizes more ways to write such a path.

Upgrade: nothing to do for most policies. If a command in a container has to use a file that one of these lists names, take the file out of the list. If it has to write a file that Git ignores, turn `protectIgnoredPaths` off for that sandbox.
