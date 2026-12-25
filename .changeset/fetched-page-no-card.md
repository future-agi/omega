---
"@omega/cli": patch
---

Fixed: Omega no longer asks before it keeps a page it has read on the web as a file of its own in `.omega-artifacts/web-fetch/`. That card came back for every page, also after "always", because its text held the size and a hash of the page. Whether a page may be read is asked as before, and so is every file that the model writes, there too. In plan mode, or where a rule of your company or of your permission profile denies `file_write` or asks about it, the page is not kept. git does not see the folder.
