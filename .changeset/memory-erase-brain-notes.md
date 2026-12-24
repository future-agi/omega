---
"@omega/cli": patch
---

Fixed: `omega memory erase` now also erases what a society learned from an erased message. The shared brain keeps the message with it, and until now both stayed there and the answer did not say so. `--dry-run` counts what goes from the shared brain first.

An entry of the shared brain names its chat session and no person, so it goes only when its session and its words both match. The last line names what may be left: other entries that name an erased session, entries with the same words and no session, and the checked answers and task splits, which name nothing. The exit status does not change for these. When a copy may be left in the shared brain or on a TrajectDB server, the count reads `2 erased, 2 verified (memory records)`, because only those are verified.

Changed: `omega memory erase` exits with 3 when a file of the shared brain cannot be read or changed. The rest is erased, and the answer names the file (`brainFilesFailed` with `--json`). It used to exit with 0 and leave the entries.

Upgrade: a script that treats every status but 0 as "nothing erased" should read 3 as "erased, but not everything". Repair or move the named file and run the erase again. If the records are gone by then, delete the file to remove the entries.
