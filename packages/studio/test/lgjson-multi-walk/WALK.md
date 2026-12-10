# New-user walk: one langgraph.json, several JavaScript graphs

**Verdict.** A `langgraph.json` that lists two graphs (`agent` and `second`, built `.mjs`), and a three-graph variant that mixes `.mjs`, `.ts` and
`.mts`, now runs under `omega serve` and `omega dev` with 0 edits: every graph is its own entry and its own assistant, named by its graph id,
and each answers a run. Before this change the same folder opened with 0 entries and `/health` 503 ("requires one graph"), with no way to
run both. `langgraph dev` registers the same graph ids. Differences that remain: Omega's assistant id is the graph id where `langgraph dev`
answers a generated UUID, and Omega's Node bridge answers with its step record (the last message's text) where `langgraph dev` answers the full message list.
A graph that cannot run is listed on its own (see the last section) and no longer hides the others.

Setup: two fresh folders, `@langchain/langgraph` 1.7.5 and `@langchain/core` 1.5.0 from npm, Node v22.23.3. Each graph module is a
`StateGraph(MessagesAnnotation)` with one node that answers "<name> answered". Two-graph `langgraph.json`:
`{"graphs":{"agent":"./src/agent.mjs:graph","second":"./src/second.mjs:graph"},"dependencies":["."]}`. Three-graph variant:
`alpha` (`./src/alpha.mjs:graph`), `beta` (`./src/beta.ts:graph`), `gamma` (`./src/gamma.mts:graph`).

## Omega, two graphs: before (BASE) and after

| Command | Before | After |
|---|---|---|
| `omega serve --project .` | `Omega agent server: two, 0 entries`, then on stderr `langgraph.json was not loaded: LangGraph execution requires one graph. Fix: keep one graph per project for now.` | `Omega agent server: two, 2 entries`, no message |
| `GET /health` | `503 {"status":"unavailable",...,"reason":"langgraph_json_refused","detail":"LangGraph execution requires one graph. ..."}` | `200 {"status":"ok","worker":"ready",...}` |
| `POST /assistants/search` | `[]` | `[{"assistant_id":"agent","graph_id":"agent"},{"assistant_id":"second","graph_id":"second"}]` |
| `POST /runs/wait` on `agent`, then on `second` | `{"detail":"Assistant not found"}` | `["agent answered"]`, `["second answered"]` (the step outputs) |
| `omega dev --project . --no-open` | `Entries: none (0 of 0 ready)` | `Entries: agent, second (2 of 2 ready)` |

## Omega, three graphs (after)

`Omega agent server: three, 3 entries`; `/health` 200; `/assistants/search` lists `alpha`, `beta`, `gamma` (assistant id = graph id); runs answer
`["alpha answered"]`, `["beta answered"]`, `["gamma answered"]`; `omega dev` prints `Entries: alpha, beta, gamma (3 of 3 ready)`.

Studio, 1280x800, light theme: `before-two-graphs.png` (empty project, with the refusal), `after-two-graphs.png`, `after-three-graphs.png` (the entries list).

## The same folders under `langgraph dev` (oracle: `@langchain/langgraph-cli`, `langgraphjs dev --no-browser`, local, no cloud)

```
two:   Registering graph with id 'agent' / 'second'
       POST /assistants/search -> graph_id second (d5ac4589-...), graph_id agent (fe096781-...)
       run agent  -> ["hi","agent answered"]     run second -> ["hi","second answered"]
three: Registering graph with id 'alpha' / 'beta' / 'gamma'  (ts and mts included)
       run alpha -> ["hi","alpha answered"]  run beta -> ["hi","beta answered"]  run gamma -> ["hi","gamma answered"]
```

Same graph ids, same one answer per graph.

## A graph that cannot run

With `{"graphs":{"good":"./good.mjs:graph","noexport":"./good.mjs","broken":"./broken.ts:graph"}}` (`broken.ts` has a syntax error), `omega serve` opens
`good`, prints under the header `! noexport: LangGraph execution requires an explicit public export. Fix: name the export: ./good.mjs:graph.` and
`! broken: ./broken.ts does not compile as TypeScript. Fix: fix the syntax error it reports when you run tsc --noEmit.`, `/health` stays 200 and
lists them in `entryDiagnostics` (`invalid_entry`), and Studio lists each with its message. A setting Omega does not run (`env`, `node_version`, ...)
still refuses the whole file, and a file that mixes Python and JavaScript graphs is refused by name.

## Limits
- The starter's `env`, `node_version` and `image_distro` keys are still refused (separate behavior).
- Not run: `omega deploy` of a several-graph project (the static check and bundle are tested), a hosted LangSmith walk, and per-graph auth (Python-only).
