---
"@omega/cli": patch
---

Fixed: `/rewind` in a large folder without git leaves the files alone that its checkpoint could not hold, and names them. A checkpoint there takes up to 5,000 files, 8 MB each and 64 MB together. There, `/redo` brings back every file that `/rewind` removed, also a large one. In a git repository, `/redo` puts nothing back when `/rewind` removed a file over 32 MB, as before.
