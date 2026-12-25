---
"@omega/core": minor
---

Fixed: a container sandbox keeps the permissions of its files and folders when it sleeps and wakes up. Before, every file came back without its right to run and a private file could be read by others, so scripts failed with `Permission denied` after a pause. Empty folders come back too, in the container and in the local sandbox. The new `restoreSnapshotWorkspace` returns everything a snapshot holds as fields for `allocate`, so a copy of a sandbox gets the same.

Upgrade: nothing to do for a sandbox that sleeps and wakes up. If you copy a sandbox with `restoreSnapshotFiles`, pass `{ ...await restoreSnapshotWorkspace(artifacts, snapshotRef) }` as the `spec` of `allocate` instead, so the copy gets the folders as well. Snapshots saved before still restore, with the files they hold, and an older Omega reads the files of a new snapshot.
