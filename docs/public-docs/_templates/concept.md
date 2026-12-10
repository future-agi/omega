# The agent loop
<!-- page: type=concept status=ready -->

The agent loop is how a run proceeds: the model is called, any tool calls it asks for are run, and their results go back to the model. The loop stops when the model answers.

<!-- TEMPLATE: One sentence of definition, then the diagram. Budget: 1,200 words. At most one included example on the page. -->

```mermaid title="The agent loop"
flowchart LR
  A[Call the model] --> B{Tool calls?}
  B -->|yes| C[Run the tools]
  C --> A
  B -->|no| D[Return the answer]
```

## Why it exists

A model cannot run code or read your data. The loop lets it ask for a tool, get the result, and continue, so an answer can rest on what the tools returned.

## How it works

Each turn sends the conversation so far and the agent's tools to the model. When the reply asks for tools, the runtime runs them and adds their results to the conversation, then calls the model again. The run ends when a reply asks for no tools. After `maxTurns` turns, the runtime switches the tools off and asks the model for a final answer.

## Where you meet it

- [Agents](../components/agents.md): `maxTurns` and the other options that shape the loop.
- [Tools](../components/tools.md): what the model is offered on each turn.

## Terms

- [Run](../reference/glossary.md#run)
- [Tool](../reference/glossary.md#tool)

## Next steps

<!-- cards -->
- [Tools](../components/tools.md): define what the model may call.
- [Tool calls and approvals](../concepts/tool-calls-and-approvals.md): where a person decides.
<!-- /cards -->
