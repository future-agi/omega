# Orchestration
<!-- page: type=landing status=ready -->

Run more than one agent, or one agent over many steps: workflows, handoffs, teams and societies.

<!-- TEMPLATE: A section hub is a lead, a card grid of its pages with one line each, and a decision table whose rows link a page and a tested example (the hub-decision gate). Budget: 400 words. No page-map tables, status banners or tracker ids. -->

<!-- cards cols=2 -->
- [Workflows](../orchestration/workflows.md): a graph of agent, tool, decision and approval nodes.
- [Handoffs and teams](../orchestration/handoffs-and-teams.md): pass a run to another agent, or run agents in order.
- [Society](../orchestration/society.md): a group of agents that splits a goal and bids for the parts.
- [Durable runs and scheduling](../orchestration/durable-runs.md): run records written to a configured store.
<!-- /cards -->

## Choose a page

| If you want | Read | Tested example |
| --- | --- | --- |
| Fixed steps with approvals between them | [Workflows](../orchestration/workflows.md) | [Cookbook 35](../../../examples/cookbook/35-human-approved-release-workflow/README.md) |
| One agent that routes to specialists | [Handoffs and teams](../orchestration/handoffs-and-teams.md) | [Cookbook 45](../../../examples/cookbook/45-triage-handoff-desk/README.md) |
| Work that runs in the background | [Durable runs and scheduling](../orchestration/durable-runs.md) | [Cookbook 40](../../../examples/cookbook/40-background-job-queue/README.md) |
