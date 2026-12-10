# Concepts
<!-- page: type=landing status=ready -->

How Omega works and why, one idea per page, each with a diagram. Start with [multi-agent patterns](multi-agent-patterns.md): Omega is built for agents that work together, from one tool loop to a verified task tree.

```mermaid title="How the parts of Omega fit together"
flowchart TD
  entry[Your code or the CLI:<br/>runAgent, createOmega,<br/>omega run] --> loop[The agent loop]
  graphs[Teams, societies,<br/>task trees, workflows] --> loop
  governed[The governed runtime:<br/>processes, budgets,<br/>receipts] -.-> loop
  loop --> models[Model<br/>providers]
  loop --> checks[Tool checks<br/>and approvals]
  loop --> recall[Memory recall<br/>and writes]
  loop --> trace[Trace<br/>events]
  checks --> tools[Your tools,<br/>MCP servers,<br/>the sandbox]
  recall --> stores[(Memory<br/>stores)]
  class loop accent
```

<!-- cards cols=2 -->
- [Multi-agent patterns](multi-agent-patterns.md): the ladder from one loop to a verified task tree, and a refund team that uses it.
- [The agent loop](agent-loop.md): what happens between the model, your tools and the answer.
- [Agents as specs](agents-as-specs.md): an agent as a JSON file you can check, diff and run.
- [Tool calls and approvals](tool-calls-and-approvals.md): the checks every call passes, and who approves.
- [The memory model](memory-model.md): what is recalled, who may see it, and what is written back.
- [Durability](durability.md): where state is recorded, and what can run again.
- [Workflow execution](workflow-execution.md): supersteps, joins, pauses and resume.
- [Workflow patterns](workflow-patterns.md): chaining, routing, fan-out, orchestrators and evaluators.
- [The governed runtime](governed-runtime.md): processes with budgets, sandboxes and receipts.
- [Receipts and evidence](receipts-and-evidence.md): trust a result only after a check passes.
- [Self-improvement](self-improvement.md): from run evidence to a reviewed change.
- [Tenancy and identity](tenancy-and-identity.md): the identity fields, and where each is enforced.
- [Portability](portability.md): one agent on any model provider.
- [Open core](open-core.md): what is open source, and how to tell.
<!-- /cards -->

## Choose a concept

| If you want to | Read | Tested example |
| --- | --- | --- |
| Know what happens between the model and your tools | [The agent loop](agent-loop.md) | [Cookbook 02](../../../examples/cookbook/02-tool-calling-agent/README.md) |
| Keep an agent in a file and run it from the CLI | [Agents as specs](agents-as-specs.md) | [Cookbook 03](../../../examples/cookbook/03-cli-spec-agent/README.md) |
| Decide which tool calls need a person | [Tool calls and approvals](tool-calls-and-approvals.md) | [Cookbook 12](../../../examples/cookbook/12-approval-gated-ops-agent/README.md) |
| Remember users without leaking between them | [The memory model](memory-model.md) | [Cookbook 25](../../../examples/cookbook/25-multi-tenant-memory/README.md) |
| Save checkpoints and plan for repeated side effects | [Durability](durability.md) | [Cookbook 39](../../../examples/cookbook/39-crash-safe-workflow/README.md) |
| Run fixed steps in parallel, with a pause for approval | [Workflow execution](workflow-execution.md) | [Cookbook 37](../../../examples/cookbook/37-parallel-research-fanout/README.md) |
| Pick between a chain, a router and an orchestrator | [Workflow patterns](workflow-patterns.md) | [Cookbook 36](../../../examples/cookbook/36-support-ticket-router/README.md) |
| Make agents work together, from a handoff to a verified task tree | [Multi-agent patterns](multi-agent-patterns.md) | [Cookbook 50](../../../examples/cookbook/50-verified-task-tree-with-reviewer/README.md) |
| Give a long-running agent a budget and a check it cannot fake | [The governed runtime](governed-runtime.md) | [Cookbook 44](../../../examples/cookbook/44-crash-recovering-governed-process/README.md) |
| Record why a result was trusted | [Receipts and evidence](receipts-and-evidence.md) | [Cookbook 59](../../../examples/cookbook/59-proof-receipts-and-promotion-ledger/README.md) |
