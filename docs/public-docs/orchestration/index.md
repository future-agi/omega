# Orchestration
<!-- page: type=landing status=ready -->

Run agents that work together, and record their progress in run stores, checkpoints and queues. The agent you write for one tool loop can hand off, join a team, take a society subtask, or solve a node of a verified task tree. Choose by who should decide the split, then by what state must be recorded and where. [Multi-agent patterns](../concepts/multi-agent-patterns.md) explains the ladder.

<!-- cards cols=2 -->
- [Society](society.md): a team that plans a goal into subtasks, trees of teams, elastic crews and verified task trees.
- [Handoffs and teams](handoffs-and-teams.md): pass a conversation to another agent, or run agents in order.
- [Agent rooms](agent-rooms.md): a channel where agents and people address each other or broadcast.
- [Workflows](workflows.md): a graph of agent, tool, decision, approval and wait steps, checkpointed round by round.
- [Durable runs](durable-runs.md): agent runs queued in a run store and run by workers; journal records describe individual steps.
- [Scheduling and queues](scheduling-and-queues.md): runs on a schedule, and a fair work queue for jobs of your own.
- [Governed processes](governed-processes.md): one supervised agent process with budgets and crash bookkeeping.
- [Subagents](subagents.md): outside programs run as sandboxed workers.
- [Choose a model for subagents](../components/subagent-model.md): specialist agents called as tools.
<!-- /cards -->

## Choose how agents work together

| If you want | Use | Read | Tested example |
| --- | --- | --- | --- |
| One agent to call a specialist and use its result | An agent tool: `createAgentTool` | [Choose a model for subagents](../components/subagent-model.md) | [Fixed model example](../components/subagent-model.md#fixed-subagent-fixedts) (`examples/docs/components/subagent-model/subagent-fixed.ts`) |
| One agent to pass the conversation to a specialist | A handoff: `maxHandoffs` on `app.run` | [Handoffs and teams](handoffs-and-teams.md) | [Cookbook 45](../../../examples/cookbook/45-triage-handoff-desk/README.md) |
| Agents in a fixed order | A team: `defineTeam` | [Handoffs and teams](handoffs-and-teams.md) | [Cookbook 46](../../../examples/cookbook/46-planner-solver-verifier-team/README.md) |
| Fixed tasks in order, each with an expected output, reading earlier tasks' results | A crew: `defineCrew` | [Crews](crew.md) | [crew.test.ts](../../../examples/docs/orchestration/crew/crew.test.ts) |
| One agent to keep a plan and pick who speaks next while the request is still open | `createLedgerOrchestrator` | [Ledger orchestrator](ledger-orchestrator.md) | [release-note.test.ts](../../../examples/docs/orchestration/ledger-orchestrator/release-note.test.ts) |
| Several agents to propose answers and one to synthesize them | `createMixtureOfAgents` | [Mixture of agents](mixture-of-agents.md) · [Troubleshooting: quorum, timeout, incomplete answers, abort](mixture-of-agents.md#troubleshooting) | [troubleshooting.test.ts](../../../examples/docs/orchestration/mixture-of-agents/troubleshooting.test.ts) |
| One agent to draft, several to check the draft in parallel, and one to revise it after each failed round of checks | `createMaltSwarm` | [MALT swarm](malt-swarm.md) | [refine.test.ts](../../../examples/docs/orchestration/malt-swarm/refine.test.ts) |
| Several agents to answer and the most common answer to win | `createMajorityVoting` | [Majority voting](majority-voting.md) | [text-vote.test.ts](../../../examples/docs/orchestration/majority-voting/text-vote.test.ts) |
| One of these architectures by name, with fallbacks in your order | `createSwarmRouter` | [Swarm router](swarm-router.md) · [Troubleshooting: `onFallback`, `all_failed`, abort](swarm-router.md#troubleshooting) · [Limit parallel router fan-out](swarm-router.md#limit-parallel-router-fan-out) | [fallback.test.ts](../../../examples/docs/orchestration/swarm-router/fallback.test.ts) |
| Agents to speak in a fixed order, or bid for each turn, and a follow-up to carry on the conversation | `createRoundRobinSwarm`, `createGroupChat` | [Round-robin swarm and group chat](round-robin-and-group-chat.md) | [continue.test.ts](../../../examples/docs/orchestration/round-robin-and-group-chat/continue.test.ts) |
| Several agents to bid for a task and the best bid to run it | `createAuctionSwarm` | [Auction swarm](auction-swarm.md) | [award.test.ts](../../../examples/docs/orchestration/auction-swarm/award.test.ts) |
| A model to plan the goal into subtasks with dependencies | A society: `runSociety` | [Society](society.md) | [Cookbook 47](../../../examples/cookbook/47-research-review-society/README.md) |
| The lead model to decide when to fan out | `createDelegateSocietyTool` | [Let a model delegate](../how-to/multi-agent/let-a-model-delegate.md) | [Cookbook 48](../../../examples/cookbook/48-delegate-to-society-tool/README.md) |
| Teams of teams, with a helper team when a check rejects a node | `runSocietyTree` | [Society](society.md#trees-and-elastic-crews) | [Cookbook 49](../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) |
| One worker per unit, re-running only the ones that failed | `runElasticSociety` | [Scale workers elastically](../how-to/multi-agent/scale-workers-elastically.md) | [Cookbook 49](../../../examples/cookbook/49-society-tree-and-elastic-workers/README.md) |
| Each part accepted only when a check you run passes | `runVerifiedTaskTree` | [Verify a task tree](../how-to/multi-agent/verify-a-task-tree.md) | [Cookbook 50](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) |
| Agents and people to talk in one channel, with a speaking floor | An agent room: `createAgentRoom` | [Agent rooms](agent-rooms.md) | [Tested example](../../../examples/docs/gaps/gap-talk/rooms/smallest.test.ts) |
| Fixed steps at once, joined afterwards | Workflow supersteps | [Supersteps, fan-out and joins](workflows-execution.md#supersteps-fan-out-and-joins) | [Cookbook 37](../../../examples/cookbook/37-parallel-research-fanout/README.md) |
| Fixed steps with a person's approval or a wait | A workflow | [Workflows](workflows.md) | [Cookbook 35](../../../examples/cookbook/35-human-approved-release-workflow/README.md) |
| An outside program as a worker | A subagent | [Subagents](subagents.md) | [Cookbook 52](../../../examples/cookbook/52-supervise-cli-subagents/README.md) |
| A team that plans and runs a task tree from your terminal | `omega chat` | [The terminal agent](../chat/index.md) | [Tested session](../../../examples/docs/chat/ch1/team-session.test.ts) |

Under a hard spend budget, one ledger covers the lead and every society member, and one deadline covers a society tree. Approvals apply to every tool call a runtime runs; built-in society members have only the tools you pass in `memberTools`, the ask tools `askMember` adds and adopted capability tools, and all of them run under `memberApproval`.

## Save progress and run later

| If you want | Read | Tested example |
| --- | --- | --- |
| A graph that resumes where it stopped | [Checkpoints, retry and resume](workflows-execution.md#checkpoints-retry-and-resume) | [Cookbook 39](../../../examples/cookbook/39-crash-safe-workflow/README.md) |
| An agent run done later, by a worker | [Durable runs](durable-runs.md) | [Cookbook 40](../../../examples/cookbook/40-background-job-queue/README.md) |
| Side effects that must not repeat | [Journaled epochs and sagas](durable-runs.md#journaled-epochs-and-sagas) | [Cookbook 42](../../../examples/cookbook/42-payment-saga/README.md) |
| A run every night | [Scheduling and queues](scheduling-and-queues.md) | [Cookbook 41](../../../examples/cookbook/41-nightly-scheduled-agent/README.md) |
| A follow-up to a finished round-robin or group chat run | [Continue a conversation](round-robin-and-group-chat.md#continue-a-conversation) | [continue.test.ts](../../../examples/docs/orchestration/round-robin-and-group-chat/continue.test.ts) |
| Jobs shared fairly between tenants | [Work queue](scheduling-and-queues.md#work-queue) | [Cookbook 43](../../../examples/cookbook/43-fair-work-queue/README.md) |
| Record a budgeted process in the configured runtime | [Governed processes](governed-processes.md) | [Cookbook 44](../../../examples/cookbook/44-crash-recovering-governed-process/README.md) |

## Orchestration plans

An orchestration plan names an objective, its participants and its work items. `omega orchestrate run` runs one gated cycle over it: when the plan's receipt is not ready, the cycle is gated and nothing is dispatched, and `--check` then exits 1.

<!-- verified-by: examples/docs/orchestration/index/orchestrate.test.ts -->
```bash
node packages/cli/dist/index.js orchestrate run --plan examples/docs/orchestration/index/release.plan.json --check
```

A new plan, whose work is not done, is gated:

<!-- output-of: node packages/cli/dist/index.js orchestrate run --plan examples/docs/orchestration/index/release.plan.json --now 2026-09-25T09:00:00.000Z -->
```text
Orchestration cycle GATED (receipt status: blocked):
  blocker: commitment_open:draft
  blocker: work_unfinished:draft
  blocker: merge_missing:draft
  blocker: gate:synchronize
  blocker: gate:integrate
  blocker: blocker:commitment_open:draft
  blocker: blocker:merge_missing:draft
  blocker: blocker:work_unfinished:draft
  blocker: repair:integrate:Integrated output evidence is missing.
  blocker: repair:synchronize:Work, commitments, or dependencies are not synchronized.
```

[Run an orchestration plan](../how-to/multi-agent/run-an-orchestration-plan.md) walks through one.

<details><summary>Source</summary>

`packages/cli/src/orchestrate-command.ts:73-146`, `packages/cli/src/orchestrate-command.ts:186-198`.

</details>

## Next steps

<!-- cards -->
- [Workflows](workflows.md): start with a graph of steps.
- [Durable runs](durable-runs.md): move agent runs out of the request.
- [Multi-agent patterns](../concepts/multi-agent-patterns.md): which way of combining agents fits your task.
<!-- /cards -->
