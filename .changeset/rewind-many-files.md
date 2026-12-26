---
"@omega/cli": patch
---

Fixed: `/rewind --files`, `/rewind --both` and `/redo` are much faster in a repository with many files. Omega started one git process for each file, also for files that had not changed. It now compares the files itself and gets all contents it needs with a few git calls: with 1,502 files the preview took 8.5 seconds and now takes 0.2.
