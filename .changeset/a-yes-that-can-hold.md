---
"@omega/cli": patch
---

Fixed: Omega also knows that a line is sure to fail, because it writes outside the open folder, when `||` stands behind that write, such as `curl … > /tmp/page.html && echo ok || echo no`. It does not ask about such a line and tells the agent where it can write.

Changed: a command counts as failed when one of its writes to a shared temporary folder was refused, also when its last step ended well.

Upgrade: nothing to do.
