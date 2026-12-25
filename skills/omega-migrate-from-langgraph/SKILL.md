---
name: omega-migrate-from-langgraph
description: Port a LangGraph.js graph (StateGraph, nodes and edges, interrupt and Command resume, checkpointers, thread_id) to an Omega workflow, one working path at a time, with a keyless test for each port. Use when a project imports from "@langchain/langgraph" and the task is to move it to Omega, or to compare the two.
license: Apache-2.0
---

# Migrate from LangGraph.js to Omega

An Omega workflow is a graph of typed nodes (`input`, `agent`, `tool`, `decision`, `wait`, `approval`, `output`, `workflow`, `map`) joined by edges. It can be written as JSON or with builders, and it runs in supersteps with a checkpoint after each one. Read the omega-core skill first ([`../omega-core/SKILL.md`](../omega-core/SKILL.md)), then [Workflows](../../docs/public-docs/orchestration/workflows.md).

The migration page this skill mirrors: [From LangGraph](../../docs/public-docs/get-started/migrate/from-langgraph.md).

## Find what to port

Search the project for these names and list every graph and the code that invokes it:

- `StateGraph`, `Annotation.Root`, `StateSchema`, `addNode`, `addEdge`, `addConditionalEdges`, `START`, `END`, `compile(`
- `interrupt(`, `new Command(`, `resume:`
- `checkpointer`, `MemorySaver`, `thread_id`, `getState`, `getStateHistory`
- `Send(`, `entrypoint(`, `task(`, and any graph added as a node of another graph (a subgraph)
- `createReactAgent` or `createAgent` inside a node: port that part with [omega-migrate-from-langchain](../omega-migrate-from-langchain/SKILL.md)

## Concept map

| LangGraph.js | Omega | Read |
| --- | --- | --- |
| `StateGraph` with `addNode` / `addEdge` | a workflow: nodes and edges in JSON, or `defineWorkflow` with step builders, run with `app.runWorkflow(workflow, input)` | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| a node that calls a model | an `agent` node naming an agent registered on the app | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| a node that runs code or a tool | a `tool` node | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| `addConditionalEdges` | `branch` edges with a `condition`, and one `fallback` edge | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| state channels and reducers | each node reads the run input and earlier nodes' outputs by path (`{{nodes.draft.content}}`) | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| `interrupt()` for a human decision, then `Command({ resume })` | an `approval` node; resume it from the SDK or with `omega workflow approve` | [cookbook 35](../../examples/cookbook/35-human-approved-release-workflow/README.md) |
| `interrupt()` waiting for outside data | a `wait` node, resumed from the SDK or with `omega workflow resume --value` | [cookbook 38](../../examples/cookbook/38-wait-for-customer-reply/README.md) |
| `checkpointer` | an awaited `onEvent` handler on `AgentWorkflowRunner` that saves each superstep's checkpoint, then resume from the saved checkpoint; `FileWorkflowRunStore` persists whole runs | [cookbook 39](../../examples/cookbook/39-crash-safe-workflow/README.md), [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| `Send` fan-out over a list known at run time | a `map` node (`mapStep`) that runs one workflow per item, with `maxConcurrency` | [Workflows](../../docs/public-docs/orchestration/workflows-options.md#fan-out-over-a-list) |
| `Send` to branches fixed in the graph | parallel branches in one superstep, then a join | [Workflows](../../docs/public-docs/orchestration/workflows.md) |
| a subgraph (a compiled graph used as a node) | a `workflow` node (`subworkflowStep`); a wait inside it pauses the parent, and resuming the parent resumes it | [Workflows](../../docs/public-docs/orchestration/workflows.md#workflows-as-steps) |

LangGraph names were checked on 2026-09-24 against <https://docs.langchain.com/oss/javascript/langgraph/interrupts>.

## Port a working graph

1. Port the model-calling code in each node as an Omega agent first (the ported quickstart agent is below). Register the agents on one app.
2. Draw the graph as nodes and edges. Keep the node ids of the LangGraph graph so traces line up.
3. Replace each `interrupt()` with an `approval` or `wait` node.
4. Test the workflow keyless with scripted models, and assert which nodes ran and in what order.
5. Run it once on real models, compare with the LangGraph run, switch the callers, then the next graph.

The ported quickstart agent, which an `agent` node can name:

<!-- include: examples/docs/skills/migrate/weather-agent.ts#L4-L26 -->
```ts
import { runAgent, tool } from "@future-agi/omega-sdk";

export async function main() {
  const getWeather = tool({
    name: "get_weather",
    description: "Get today's weather for a city.",
    inputSchema: { city: "string" },
    execute: ({ city }: { city: string }) => ({ city, forecast: "sunny, 24 degrees" })
  });

  const result = await runAgent(
    {
      name: "Weather assistant",
      instructions: "Call get_weather before you answer, then reply in one sentence.",
      model: "openai:gpt-6-luna",
      tools: [getWeather]
    },
    "What is the weather in Lisbon?",
    { maxTurns: 5 } // at most 5 model calls in the tool loop (the default is 8)
  );
  console.log(result.content);
  return result;
}
```

A release workflow with an approval gate, as JSON. The `approval` node stops the run; a `branch` edge on `output.approved` picks publish, and the `fallback` edge picks hold:

<!-- include: examples/cookbook/35-human-approved-release-workflow/release.workflow.json -->
```json
{
  "id": "human-approved-release",
  "name": "Human-approved release",
  "entryNodeIds": ["input"],
  "nodes": [
    { "id": "input", "kind": "input" },
    {
      "id": "draft",
      "kind": "agent",
      "label": "Draft the release notes",
      "config": { "agentId": "release-writer", "input": "Version {{input.version}}. Changes: {{input.changes}}" }
    },
    {
      "id": "approval",
      "kind": "approval",
      "label": "Release manager sign-off",
      "config": {
        "approvalId": "release-approval",
        "reason": "Read the release notes, then approve or reject the release.",
        "inputFrom": "nodes.draft.content"
      }
    },
    {
      "id": "publish",
      "kind": "output",
      "config": {
        "input": { "action": "publish", "version": "{{input.version}}", "notes": "{{nodes.draft.content}}", "approvedBecause": "{{nodes.approval.reason}}" }
      }
    },
    {
      "id": "hold",
      "kind": "output",
      "config": {
        "input": { "action": "hold", "version": "{{input.version}}", "rejectedBecause": "{{nodes.approval.reason}}" }
      }
    }
  ],
  "edges": [
    { "id": "input-draft", "source": "input", "target": "draft" },
    { "id": "draft-approval", "source": "draft", "target": "approval" },
    {
      "id": "approved",
      "source": "approval",
      "target": "publish",
      "kind": "branch",
      "condition": { "path": "output.approved", "equals": true }
    },
    { "id": "otherwise", "source": "approval", "target": "hold", "kind": "fallback" }
  ]
}
```

## What has no equivalent

Each was checked in the Omega code on 2026-11-20:

- **Pregel-level APIs.** Write the graph as nodes and edges, or use the functional API (`entrypoint`, `task`).
- **An `interrupt()` call inside a graph node's code.** A graph pause is a node of its own (`wait` or `approval`), so a node that pauses halfway is split in two. The functional API's `interrupt()` does pause mid-function.
- **ACP and AG-UI.** Omega speaks neither protocol.

## Checklist

- [ ] Every graph is listed with its nodes, its interrupts and the code that invokes it.
- [ ] Each subgraph is a `workflow` node, and each `Send` over a run-time list is a `map` node.
- [ ] Each ported workflow has a keyless test that asserts the nodes that ran.
- [ ] Each interrupt is an `approval` or `wait` node, and the code that resumes it is ported.
- [ ] Runs that must survive a restart save checkpoints, and a test resumes one.
