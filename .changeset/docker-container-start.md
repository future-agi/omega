---
"@omega/core": patch
---

Fixed: a `DockerSandbox` follows the paths of a command as the container does, also above its workspace, when it applies `forbiddenPaths`, `forbiddenNames` and `readOnlyNames`.

Upgrade: nothing to do for most policies. If a command in a container has to use a file that one of these lists names, take the file out of the list.
