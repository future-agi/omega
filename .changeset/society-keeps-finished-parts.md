---
"@omega/core": minor
"@omega/cli": minor
---

Fixed: when some parts of a society's plan fail, the finished parts no longer run again. The helper that a node grows for the open parts now gets the plan and the finished answers, and runs only the parts that failed or never started. No planning call is made for them. A part that cannot be done as it was written is planned again, that part alone: its answer was not accepted, its change to the work directory was not merged, its model refused the request, or it failed in the helper too. A plan the host fixed is not planned again. This holds with and without a swarm hub. Before, the helper planned again without the finished answers, and could run the whole goal a second time. `omega society run` also says on stderr how many parts were not done and names the first three with their reasons; the exit status is unchanged. The reason of a part that a worker of a swarm hub, or a `workerExecutor` of your own, could not do is now the error itself instead of "worker executor failed before producing a usable artifact". A part whose id is longer than a swarm hub takes no longer ends the run.

Upgrade: nothing to change. `SocietyRunResult` has the new optional field `continues`, which names the run a helper went on from and the parts it was given. A helper that goes on with a plan has the goal "Finish the ... parts that are still open", and its growth event has no specialist role unless a part is planned again. Code that read the unmet goal or the role from there reads `continues` instead.
