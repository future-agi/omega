# New-user walk: a LangGraph.js graph written in TypeScript

**Verdict.** The stock LangGraph.js starter's graph path (`./src/agent/graph.ts:graph`, which imports `./state.js` for `state.ts` and
imports types such as `BaseMessage` without `type`) needs **0 edits** to run under `omega serve` and `omega dev`: no build step, one entry,
`/health` 200, one assistant, a run that answers. Before this change the same folder opened with 0 entries and a 503.
The starter's `langgraph.json` still carries three other keys, `env`, `node_version` and `image_distro`, that Omega refuses on its own
terms (their refusal text is unchanged here); this walk removed them first, so **the full starter is not yet a zero-edit project**.
Answers differ in shape from `langgraph dev`: Omega's Node bridge runs a graph in replay mode and answers with its step record and the last
message's text, and its default assistant id is the graph id (`agent`) where `langgraph dev` answers a generated UUID.

Setup: `new-langgraphjs-project` as vendored in `packages/bridge-runtime-node/fixtures/langgraph-js` (commit 04905cde), dependencies from
`npm install --omit=dev --legacy-peer-deps` (`@langchain/langgraph` 1.7.5, `@langchain/core` 1.5.0), Node v22.23.3.
`langgraph.json` for the walk: `{"graphs":{"agent":"./src/agent/graph.ts:graph"},"dependencies":["."]}`.

## Omega before (BASE 1a1366d6) and after (this branch)

| Command | Before | After |
|---|---|---|
| `omega serve --project .` | `Omega agent server: starter, 0 entries`, then on stderr `langgraph.json was not loaded: ./src/agent/graph.ts requires built JavaScript (.js or .mjs) for LangGraph execution. Fix: build to .js/.mjs and point langgraph.json at the built file.` | `Omega agent server: starter, 1 entry`, no message |
| `GET /health` | `503 {"status":"unavailable","worker":"ready","deployment":null,"reason":"langgraph_json_refused","detail":"./src/agent/graph.ts requires built JavaScript ...","stopped":null}` | `200 {"status":"ok","worker":"ready","deployment":null,"stopped":null}` |
| `POST /assistants/search` | `[]` | `[{"assistant_id":"agent","graph_id":"agent","name":"graph",...}]` |
| `POST /runs/wait {"assistant_id":"agent","input":"hi"}` | `{"detail":"Assistant not found"}` | `{"input":"hi","steps":[{"nodeId":"agent","kind":"agent","status":"succeeded",...,"output":"Hi there! How are you?"}],"bridge":{"entryId":"agent","state":"replay",...}}` |
| `omega dev --project . --no-open` | `Entries: none (0 of 0 ready)` | `Entries: agent (1 of 1 ready)` |

Studio, 1280x800, light theme: `before-studio-entries.png` (empty state with the refusal and its fix) and `after-studio-entries.png` (the `agent` entry,
framework `@langchain/langgraph`, runtime node 22.23.3, state replay).

## The same folder under `langgraph dev` (oracle: `@langchain/langgraph-cli`, `langgraphjs dev --no-browser`, local, no cloud)

```
▪ Registering graphs from <project>
┏ Registering graph with id 'agent'
┗ [1] { graph_id: 'agent' }
▪ Server running at 127.0.0.1:2024
POST /assistants/search -> [{"assistant_id":"fe096781-5601-53d2-b2f6-0d3403f7e9ca","graph_id":"agent","name":"agent",...}]
POST /runs/wait {"assistant_id":"agent","input":{"messages":[{"role":"user","content":"hi"}]}}
  -> {"messages":[{"content":"hi",...,"type":"human"},{"content":"Hi there! How are you?",...,"type":"ai"}]}
```

Same graph, same reply text ("Hi there! How are you?"), one registered graph `agent` in both.

## Limits
- Not run: the three-graph variant (multiple graphs is a separate change), `omega deploy`, and a hosted LangSmith walk.
- Compilation is esbuild, in memory: no type checking, and `tsconfig.json` settings (for example `paths`) are not applied.
