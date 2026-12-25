---
"@omega/core": patch
---

Fixed: one file with an odd name no longer keeps a managed sandbox from going to sleep. A name with a control character or a backslash is now saved and comes back when the sandbox wakes up; before, `snapshot` and `hibernate` failed with `snapshot_corrupt`, "has an unsafe relative path". A path that leaves the workspace is still refused, and the message shows control characters in a name escaped. On a Windows host a backslash separates folders, so a name with one is still refused there.

A name that is not valid UTF-8, which a program on Linux can write, cannot be saved: that file or folder is left out of the snapshot and is gone after the sandbox slept, as before. The metadata of `snapshotRef` now names it in `leftOut`. In a container sandbox such a name also made `hibernate`, `resume` and `destroy` fail with `cleanup_failed` or `cleanup_pending`, so the sandbox never woke up; it now sleeps, wakes up and can be destroyed.

Upgrade: nothing to do. `isSafeSnapshotPath` from `@omega/core` now accepts control characters other than U+0000, and outside Windows a backslash. An older Omega refuses to wake a sandbox whose snapshot holds such a name.
