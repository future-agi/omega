---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: a society with a budget spends about that budget and finishes what it pays for. Every model call of the society now asks the budget before it starts, a call sent again after a rate limit included, and holds what it is expected to use while it runs: its messages and tools, and the mean output of the calls that finished (1,024 tokens before the first), corrected by what those calls really cost. A call that has no room beside those waits instead of being refused; calls are refused only once the budget is reached. A run can still end over its budget by what the calls already running cost: often less than one member call, and several when calls that started together answer with far more than was expected of them. Before, members were not asked, so a run of many teams could cost several times its `--token-budget` or `--cost-budget-usd`, and teams were refused while money was left. This holds for `--token-budget` and `--cost-budget-usd` in `omega chat` and `omega society run`, for `--max-budget-usd`, and for `Charter.budget.tokens` in `runSocietyTree`. With `--max-budget-usd`, a hard cap, the lead's own call can also wait for a call that is running beside it near the cap. Without a budget nothing changes.

Fixed: with a budget, a team that has its plan works before the next team plans, and the teams that plan at once hold at most a tenth of the money left (one is always allowed). The money ends in finished parts and not in plans. The teams and parts that did not run are named, as before.

Changed: a run that finished only by going over its budget now stops at about that budget, so it can end with fewer parts done than before.

Added: `createSocietyRunLimiter(n, { startedTeamsFirst: true })` gives a waiting turn to a team that has begun before a new team's planning; a tree whose charters set `budget.tokens` does so by itself. `createSpendQueue()`, `createOutputEstimate()`, `createSpendScale()` and `expectedInputTokens(request)` let a host hold and wait for budget room in the same way, and `isSocietyPlanningCall(request)` says whether a model call plans a society. `SocietyTokenBudget` takes an optional `start`, which asks for a call's place.

Upgrade: if a script relied on a society going over its budget, raise that budget by about one round of calls (one call for each member that works at the same time) to get the same parts done. Nothing else needs a change. With `budget.tokens` set, calls that ran side by side can now run one after the other near the end of the budget, and the first teams finish before the last ones plan. The time a call waits for its budget counts against the run's time limit (`--max-seconds`, `maxWallClockMs`), not against a member's (`perSubtaskMs`, `--member-timeout`). Code that implements `SocietyTokenBudget` itself keeps its old behavior, a check before each call and no wait, until it adds `start`.

<!-- api-compatible: @omega/core#SocietyRunLimiter.run - `run` takes one more optional parameter, `startsTeam`; code that calls it or implements it with two parameters still compiles, and a limiter that ignores it keeps its order -->
