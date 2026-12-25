---
"@omega/cli": patch
---

Fixed: in a folder you have not trusted, `omega memory` commands without `--store` no longer use or change the memory of another project when the repository brings `.omega` as a link to it. The error names both ways on: name the file with `--store` (for `omega memory team`, the folder with `--root`), or trust the folder. A memory there from before 1.8, which is not encrypted, is read with `--store` and never written.
