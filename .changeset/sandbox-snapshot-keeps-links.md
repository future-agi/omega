---
"@omega/core": minor
---

Fixed: a sandbox gets its symbolic links and the dates of its files and folders back when it sleeps and wakes up. Before, a container sandbox lost all its links, so tools in `node_modules/.bin` and a Python environment were gone after a pause, and a local sandbox with a link could not sleep at all. A link that leaves the workspace, a pipe and a socket are not kept, and the metadata of the snapshot says how many were left out and names them (`leftOutCount`, `leftOut`). In a container, a link to the Python interpreter of the image is kept.

Upgrade: nothing to do for a sandbox that sleeps and wakes up. A local sandbox with a link now sleeps instead of failing with `invalid_workspace`; if you relied on that error, read `snapshotRef.metadata.leftOutCount` of the record that `hibernate` returns. Snapshots saved before still restore, with what they hold, and an older Omega reads the files of a new snapshot.
