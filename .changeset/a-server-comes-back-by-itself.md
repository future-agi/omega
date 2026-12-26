---
"@omega/core": patch
"@omega/studio": patch
"@omega/agent-server": patch
"@omega/cli": patch
---

Fixed: `omega serve` starts its worker again after it kept exiting. After three exits within 30 s, or a restart that could not load the project or any of its entries, for example while their database was away, it stayed up, refused every run and never started a worker again. It now tries again after 30 s, then after twice as long each time, up to 5 minutes, and writes a line to stderr for every exit, wait and restart. When only some entries could not be loaded, the others go on, and the line names those that could not. `omega dev` still waits for you to save a file.

Fixed: one damaged `process/kernel.snapshot.json` no longer stops the start of a harness or a server. Every save keeps the version before it as `kernel.snapshot.json.bak`. When the newest file is damaged, Omega starts from that copy, keeps the damaged file beside it, and says in one line from when the copy is: spending and other changes after it may be missing. Without a good copy the start still stops, and the error names the file and what to do.
