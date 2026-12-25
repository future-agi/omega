---
"@omega/cli": patch
---

Fixed: a chat attached to a managed workspace no longer refuses a message such as `save the chart as @out.png` because of a file that does not exist. A message that names an existing file of this computer is still refused, because a managed task cannot read it.
