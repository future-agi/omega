---
"@omega/cli": patch
---

Fixed: on Node 24 and later, an update of an npm install now deletes the links in the replaced copy when it cannot delete that copy as a whole, for example because a folder in it belongs to another account. Links to a folder, or to a file that is gone, used to stay behind. A link that an earlier update or npm left beside the `omega` command goes too, and no longer stops an update that has to point the command at another file. On every Node version, the clean-up now deletes only the link itself and never the files it points to.
