---
"@omega/studio": patch
---

Fixed: in `omega serve` and `omega dev`, an answer that streams no longer waits for the disk at each word. Every piece of a model's answer is stored before the next one is taken, and each write waited until the disk had it, about 2 milliseconds on a cloud machine: an answer of 200 words took a second longer than the model needed, and takes a third of a second longer now. A piece is stored without that wait, on SQLite and on Postgres. A killed server still loses nothing; a power cut can take the pieces that came after the last finished step or call.
