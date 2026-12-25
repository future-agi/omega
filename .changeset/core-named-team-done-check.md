---
"@omega/core": patch
---

Fixed: a run of a named team (`runNamedTeam`) that leaves something out now says so. When a planned part could not be used, because of a wrong shape or an unknown role, or when the task names a member that has no part and gave no answer, the run ends `partial` and `output` has one line for each. Before, a run that asked one of five named members ended `completed`. In doubt it stays `completed`: a member that the planner leaves out in the task's own words, or for which it says that another part or the joining answers, does not count as missing.

Upgrade: a run that named somebody nobody asked now ends `partial` where it ended `completed`; `output` still begins with the answer. To leave a member out, say so in the task.
