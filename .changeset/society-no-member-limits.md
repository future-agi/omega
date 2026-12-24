---
"@omega/core": minor
"@omega/cli": minor
---

Changed: a society has no limit on roles, members, teams or depth unless you set one. How many work at once (`OMEGA_SOCIETY_FAN_OUT_CONCURRENCY`, `--max-concurrent-subtasks`), the time limit and the budgets bound a run. In `omega chat`, `delegate_to_society` refused more than 8 roles or children and 12 members, `/task-tree` cut a plan at 8 nodes, a model-derived team stopped at 6 roles, an elastic team at 6 to 12 members and `/society-config depth` at 4. `omega society run` had a default of 5 members (`fixed`, `tree`) or 8 (`elastic`). `--max-agents` and, in the full-screen chat, `/society-config agents|depth` still set a limit, and take `unlimited`. The tools no longer tell the model a largest number.

Changed: the society views stay readable with hundreds of members: the crew strip starts with the counts when it cannot name everyone, the narration ends with one line that points to ⌃A instead of falling silent, and Society Watch (⌃A) shows the members around the selected one, says which of how many (`1–15 of 500`) and moves a screen at a time with PgUp and PgDn. Before, its board left out the teams whose members came after the first screenful, and its member list was as long as the society.

Fixed: `delegate_to_society` seats each role with the member made for it and asks no model. Before, the chat asked for a score for every role and member, so 8 roles cost 64 model calls before any work began. Forming a society of many roles is also much faster: a run of 100 roles spent about 13 seconds on it and now spends less than one.

Changed: inside a society, a model call answered with 502, 504 or 529 is also sent again up to 6 times when no `--max-retries` or saved `maxRetries` is set, as one refused with a rate limit is; it was 3.

Upgrade: in `@omega/core`, `proposeSocietyRoles`, and `runSociety` and `delegate_to_society` without roles, keep every role the model proposes; to keep at most 5 as before, pass `maxRoles: 5` to `proposeSocietyRoles` and give the result as `roles`. `createDelegateSocietyTool` keeps its default limits (8 roles, 8 children, 12 members, depth 3), and `admissionMaxChildren` now takes `Infinity` as `maxRoles`, `maxAgents` and `maxDepth` do. Without an `emergenceProvider` it makes no model call to match roles to members; pass one to have a model score them.
