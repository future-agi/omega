---
"@omega/cli": patch
---

Fixed: Omega also notices a write outside the open folder when `||` stands behind it, such as `curl … > /tmp/page.html && echo ok || echo no`. The first time, it does not ask about a line that writes only to `/tmp` and tells the agent where it can write.

Changed: a command counts as failed when one of its writes to a shared temporary folder was refused, also when its last step ended well.

Upgrade: nothing to do.
