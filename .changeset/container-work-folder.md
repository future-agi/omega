---
"@omega/core": patch
---

Fixed: a command or a service of a container sandbox that starts in a folder that is not there yet (`cwd`) can write in it. Docker made the folder as root, so the command got "Permission denied", and the folder, or the whole workspace of `ContainerSandboxProvider`, could not be deleted afterwards. Omega now makes the folder first, as the user it runs as. A folder that `antiLeak` protects is refused.

Changed: when a process ended without giving its `DockerSandbox` folder back, the refusal "foreign stale lease" says how to look for its container and which file to delete.

Upgrade: nothing to do. A folder that Docker made as root before stays as it is.
