# Showcases
<!-- page: type=landing status=ready -->

Showcases are complete projects in which Omega's parts work together: agents on a team, tools, memory, approvals, budgets, checks and recorded state in one program. Each one runs from a checkout with no API key, its test runs in CI, and `OMEGA_LIVE_MODEL` runs it on the model provider you choose.

## Choose a showcase

| If you want to see | Read | Tested example |
| --- | --- | --- |
| A planner that splits a feature into a task tree, engineers in sandboxes, and tests the agents cannot edit deciding what counts, through a crash and a resume | [An engineering team of agents](engineering-team.md) | [team.test.ts](../../../examples/docs/showcases/engineering-team/team.test.ts) |
| Triage handing conversations to specialists who share memory in PostgreSQL, refunds that wait for a manager, and a release that evals decide | [A support organization of agents](support-org.md) | [support-org.test.ts](../../../examples/docs/showcases/support-org/support-org.test.ts) |
| An elastic crew answering a research question with sources it can defend: claims kept only when a check finds them, a reviewer that sends weak facets back, and a tool forged when the crew lacks one | [A research society of agents](research-society.md) | [research-society.test.ts](../../../examples/docs/showcases/research-society/research-society.test.ts) |
| An agent with its built-in organs, tool memory and the tool forge, and a learning loop that proposes spec changes from its traces; held-out evals and promotion rules gate each spec change, and governed admission gates each forged tool | [An agent with gated change proposals](self-improving-agent.md) | [self-improving-agent.test.ts](../../../examples/docs/showcases/self-improving-agent/self-improving-agent.test.ts) |

## All showcases

<!-- cards cols=2 -->
- [An engineering team of agents](engineering-team.md): a verified task tree, an elastic docs crew, sandboxes, approvals, a budget per subtask, receipts, and a run that resumes after `SIGKILL`.
- [A support organization of agents](support-org.md): handoffs, a fixed-order team, shared memory through `MemoryStore`, approvals recorded in a permission store and an eval-gated release.
- [A research society of agents](research-society.md): an elastic crew with one researcher per facet, verified claims, a knowledge graph, a reviewer and a governed tool forge.
- [An agent with gated change proposals](self-improving-agent.md): organs, tool memory, a forged and trialled tool, change proposals from traces, and changes promoted only through gates.
<!-- /cards -->

Each showcase climbs the [multi-agent ladder](../concepts/multi-agent-patterns.md) on purpose, so you can see the rungs combine. The [cookbook](../../../examples/cookbook/README.md) has smaller recipes, one idea each.

[What you can build](../get-started/use-cases.md) matches common use cases to the tested Omega page that builds each one. The [Omega Hub](community.md) holds apps, agents, teams, skills, plugins, MCP servers and workflows you can copy and run, and says how to add yours.
