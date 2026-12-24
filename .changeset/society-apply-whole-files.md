---
"@omega/core": minor
"@omega/cli": patch
---
Fixed: bringing a society member's file into the work directory no longer damages the file it replaces. The new version is now written under a temporary name in the same folder, checked against the version that was read, and renamed into place. Before, it was copied straight over the file, so a full disk left the file cut off or empty. This covers the merge after each wave, and the files `omega society run --member-copies` and `omega chat` apply after your approval.
A file that becomes a folder is moved aside first. If the folder cannot take its place, the file is put back, or kept under a temporary name that the status line gives; before, it was removed first.
A member's file is read once, as the regular file that was listed and never past its listed size. Anything else found at its path is left out and named, and the rest is still applied.
Fixed: a file is written only when its folder is still part of the project.
Fixed: a society run no longer ends `partial` because a member installed packages in its own copy. An entry of a name that is never merged, such as `node_modules`, is still listed in the merge record's `failed`, now with `neverMerged: true`. This also changes the exit code of `agent-harness run --profile society` with a `--workdir` and members that work at the same time: when nothing else is missing, the run is now `completed` and exits 0; before, it was `failed` and exited 1.

A change that a merge left out stays named, with its member, and keeps the run from `completed` whatever a later member does to that path. Only when the path holds exactly the left-out version at the end is nothing missing; its entry then has `arrivedLater: true`. A run resumed with `durableDispatch.resume` names what the subtasks it reuses left out, and the conflicts they are part of; before, it could end `completed` without them. For that, a run with a `workDirectory` and a queue file keeps `<queueFilePath>.unmerged.json` beside it while something is missing.

A path that already holds the member's version counts as applied; before, it was reported as changed by you.

A path that cannot be applied is now reported with its own reason, such as `no space left on device` or `permission denied`. Before, the status line said it had changed in your tree.
A run's copies are removed after the apply also when a member left a read-only folder in one. A folder that still cannot be removed is named in the status line; before, the run said that nothing was applied.
Added: `mergeSocietyWorkDirectoryCopies` takes `expected` on a copy, the snapshot of what was shown for approval, and does not merge a copy that holds anything else. With `dryRun` it changes nothing and returns what a merge would bring in, hold back and fail on.

Upgrade: nothing to change, unless you relied on `partial` to notice a `node_modules` or `.git` that a member made: read `neverMerged` in `failed` instead. A file is now replaced by a new one, so a hard link to the old file keeps the old content, and replacing a file needs write access to its folder.
