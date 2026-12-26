---
"@omega/core": patch
"@omega/cli": patch
"@omega/agent-harness": patch
---

Fixed: a team does every part of its plan. A part whose sentence read almost like an earlier one was left out, so of "count the orders of the store in Lyon", "... in Porto" and "... in Turin" only one ran, and the run was still reported as completed. Two parts are the same now only when nothing tells them apart: another name, number, sign, capital letter, file, member or criterion makes another part, in every language. This holds for `omega society run`, for teams in the chat, and for `runSociety` and `runNamedTeam`.

Fixed: `runNamedTeam` and the `team_run` tool also run a plan of more than 20 parts to its end, and a plan whose parts wait for each other as it was made.

Such a run makes a model call for each of its parts, so more than before when parts were left out. Budgets and `maxSubtaskRuns` limit it as they did; for a named team, `limits: { maxSubtaskRuns: 20 }` stops at 20 parts, and `limits: { maxRounds: 20 }` after 20 parts of a chain.
