---
"@omega/core": patch
---

Fixed: a managed task no longer loses its time limit while nothing works on it. `perTask.maxWallMs` now counts only the time the task works. A task that waited in the queue, was paused, waited for an approval or was cut off by a stopped server goes on with the time it has left, however long that took. Before, the limit counted from the task's creation, so a long pause ended the task as soon as it continued. Stopping a task again and again gives it no extra time, as long as its saved state is kept and nothing in your own code blocks the whole process. The time is given back once the task's running drive has ended: a host that holds a drive open, for example while it waits for an answer, still uses up the limit.

Upgrade: nothing to do. A task that was stopped under an older `@omega/core` goes on too. If you relied on `perTask.maxWallMs` to end a task a fixed time after it was created, cancel the task at that time instead.
