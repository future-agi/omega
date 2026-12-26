---
"@omega/core": patch
---

Fixed: one damaged `process/kernel.snapshot.json` no longer stops the start of a harness or a server with a bare JSON error. Every save now keeps the version before it as `kernel.snapshot.json.bak`. When the newest file is damaged, Omega starts from that copy, keeps the damaged file as `kernel.snapshot.json.corrupt-<time>-<id>` and prints one line with the time of the copy and the note that spending and other changes recorded after it may be missing. When there is no good copy, or it cannot be put in place, the start still stops, and the error now names the file and says what to do. If the file is gone but its copy is there, Omega starts with an empty record as before, says so, and keeps the copy under another name. The same holds for a file you pass to `loadProcessKernel({ snapshotPath })`.

Upgrade: nothing to do. The file has the same format, a folder of an earlier version opens as it is and gets its copy at the first save, and an earlier version ignores the new files. The errors for a damaged file and for a file of a newer version keep their class and code; only their messages are longer. A script that lists the `process` folder finds one more file there.
