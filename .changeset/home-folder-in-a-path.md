---
"@omega/cli": patch
---

Fixed: when the model names a file `~/notes.txt`, Omega means your home folder. Before, the question named `~/notes.txt`, and a yes made a folder named `~` in your project. A project that really has a folder of that name keeps it.
