---
"@omega/core": minor
"@omega/cli": patch
---

Fixed: `--token-budget` and `--cost-budget-usd` in `omega chat` stop a `delegate_to_society` call too. Past one, the delegation starts no further member, at any depth; what its members finished stays in its answer, which names the budget (`stoppedBy`) and the parts that are not done (`notDone`). With the budget spent already it starts nothing and says so. Before, a delegation was counted but not stopped, so with no limit on members it could run far past the budget. Without a budget nothing changes.

Added: `createDelegateSocietyTool` takes `getWorkBlockReason`, asked before each piece of work (a reason starts no further member and keeps the finished work), and `onNodeDiagnostic`, called with each society's own result, as `runSocietyTree` does.

Upgrade: nothing to change; both options are optional.
