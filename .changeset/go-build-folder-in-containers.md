---
"@omega/core": patch
---

Fixed: `go test` and `go run` work in a container sandbox. They start the program they have just built, and Docker lets no program start from the container's `/tmp`, so correct code was reported as failed with "permission denied". Containers with a read-only root filesystem now have a second folder in memory, `/omega-build`, and `GOTMPDIR` and `GOCACHE` point to it. `/tmp` stays protected as before. The folder may hold four times `tmpfsSize` (256 MB by default), lies outside the workspace, and is gone with the container.

Upgrade: nothing to change. A `GOTMPDIR` or `GOCACHE` that your image or the command sets is kept; one that points into `/tmp` still cannot start programs, so remove it to use the new folder. Code that compares the arguments of `buildRunArgs` or `buildServiceRunArgs` finds one more `--tmpfs`, and the container CLI is asked once per provider, and for each service, with `image inspect`, which variables the image sets.
