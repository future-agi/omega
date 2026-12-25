---
"@omega/cli": patch
---

Changed: when `file_move` ran in the turns that `/rewind` takes back, a file stays if no other file would have its text afterwards, also with `--include-unscoped`. This holds for what a command moved, copied or made, not for a file that Omega's file tools made new. The answer names each one under "Left as it is now" (`keptOnlyCopies` with `--json`). If a folder that held files at the checkpoint has become a file, `/rewind` stops, names the path and changes nothing.
