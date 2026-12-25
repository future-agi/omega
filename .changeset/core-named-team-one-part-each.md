---
"@omega/core": patch
---

Fixed: a named team now asks every member the task needs. When a task asks the same of several regions, sites, customers, languages or files, the planner gives each member that stands for one of them its own part. Before, parts that read almost alike were dropped as duplicates, so often only one member was asked, or a member with one part for each language did only the first. The planner also reads each member's name and whole description, and plans one part for a small task.

Upgrade: a team run can make more model calls than before, one for each part the planner gives a member. A society without a named team is planned as before.
