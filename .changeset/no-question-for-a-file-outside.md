---
"@omega/cli": patch
---

Fixed: Omega no longer asks to change a file that it cannot change. For a file outside the open folder the approval card came, and after a yes the call was refused all the same. Now nobody is asked, and one sentence says which folder is open, that the file lies outside it, and what helps: `/add-dir --write <folder>` for this chat, or opening Omega there.
