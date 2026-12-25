---
"@omega/cli": patch
"@omega/core": patch
---

Fixed: on Linux, when Omega was started in `/tmp` itself, a sandbox command saw an empty folder, and what it wrote there was lost although it reported success. Commands work in the real folder now. The same holds for `/tmp` when the workspace is `/`.

Upgrade: nothing to change. When the workspace is `/tmp` itself, a socket file that one command creates there cannot be used or removed by the next command; use a folder such as `/tmp/work`. When `/tmp` holds more than 100,000 files and folders, commands that start in it are refused in these two workspaces; use a folder such as `/tmp/work` as the workspace then, too.
