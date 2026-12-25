---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a society no longer loses a member's work when a file disappears or moves while the member's copy of the work directory is read (`--member-copies`, or `workDirectory` with `maxConcurrentSubtasks` above 1). A file that was removed counts as not there, one that was renamed or moved is merged at its new path, and the rest of the copy is merged. Before, nothing from that member was merged and its copy was removed.

A copy that holds work which was not merged is now kept: the copy of a member that was still writing when its time ran out, of a team that was stopped, one that could not be read, or one in which files still came and went at the last reading. What a process writes to a copy after it was read is not looked for. The final answer names it, `omega society run --member-copies` names it in its status line and on its approval card, and its merge record has the path in the new optional field `keptCopy`. A single file that could not be brought in is saved beside the conflicts' versions, and `failed[].savedPath` names it.

Upgrade: nothing to change. A host that gives a society its own `memberWorkDirectories.parentDirectory` removes the copies named by `keptCopy` once it has read them; in a git repository each is a worktree, so with `git worktree remove --force <path>`.
