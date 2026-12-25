---
"@omega/core": patch
---

Fixed: on Linux, a command of a local sandbox with `confineShell: "auto"`, `tempDirectory: "shared"` and nothing on the host to protect or hide can open Unix sockets again, as in 1.9. They stay shut where a container runtime listens on an abstract socket of the host. With `/` or `/tmp` itself as the workspace, a socket of the host in there counts as the workspace's own, as in 1.9.
