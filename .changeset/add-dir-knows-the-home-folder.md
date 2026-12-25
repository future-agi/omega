---
"@omega/cli": patch
---

Fixed: `/add-dir` takes `~` for your home folder, as the chat shows it. Before, `/add-dir --write ~/other` named a folder `~` inside the open one, said it was on, and Omega still could not change your files. A folder that does not exist is now refused, and the answer of `/add-dir --write` is one plain line.
