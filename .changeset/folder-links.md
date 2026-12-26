---
"@omega/core": patch
"@omega/cli": patch
---

Changed: a command that goes through a folder and follows the links in it, such as `grep -R`, `cp -rL` or `tar -h`, is refused when one of these links leads to a protected file. The message names the link and the way to leave it alone. A program that Omega does not know is asked about in that case. In a folder without such a link every command runs as before.

Upgrade: nothing to change.
