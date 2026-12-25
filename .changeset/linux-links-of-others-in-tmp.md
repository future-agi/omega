---
"@omega/core": patch
---

Fixed: on Linux, a symbolic link that another user has in a folder like `/tmp` no longer makes Omega refuse every command of a local sandbox. It happened with a shared `/tmp` (`tempDirectory: "shared"`, or `/tmp` in `extraWritablePaths`), and with such a link in `/run/lock` or `/run/screen` in every sandbox. What the link leads to is protected or hidden at its real place, as with any other link.
