---
"@omega/cli": patch
---

Fixed: `omega update` of a copy that the install script installed now finishes on a slow connection. The whole download had two minutes, however far it was. Now it ends when nothing has come for two minutes, and after an hour at the latest. While you wait, `omega update --yes` says how far the download is.
