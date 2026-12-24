---
"@omega/core": minor
---

Added: `maxConcurrentSubtasks` in the named-team run options sets how many members work at once, and `memoryTools` takes `scope: "agent"`, which keys saved facts by the running agent's id.

Upgrade: nothing to change. Both options are optional, and a tool set without `scope: "agent"` behaves as before. A named team without `planner.roles` now takes one role from each member of its roster, where one model call proposed them before; set `planner.roles` to choose them.
