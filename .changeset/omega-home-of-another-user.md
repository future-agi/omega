---
"@omega/cli": patch
---

Fixed: when `~/.omega` belongs to another user, usually after one run with `sudo`, a command that stops because of it says so and gives the `chown` command that repairs it. It printed `EACCES: permission denied, lstat ...` before.
