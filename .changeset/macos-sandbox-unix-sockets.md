---
"@omega/core": patch
"@omega/cli": patch
---

Fixed: on macOS, the confined shell keeps commands from the Unix sockets inside a protected secret path, as it keeps them from the files there. Sockets in the workspace and elsewhere still work, and so do those in a secret path that you made readable as a whole with `kernelReadableProtectedPaths` or `OMEGA_SHELL_KERNEL_READABLE`; a readable folder further down in one does not keep its sockets.

Upgrade: if commands in the confined shell use gpg-agent as your ssh agent, for example for `git push`, add `$HOME/.gnupg` to the paths in `OMEGA_SHELL_KERNEL_READABLE`. Commands can then read the files there too.
