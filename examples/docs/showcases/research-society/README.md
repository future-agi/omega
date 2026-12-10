# Research society: the code of the showcase

The code of [A research society of agents](../../../../docs/public-docs/showcases/research-society.md).
A planner splits a question into facets; an elastic crew runs one researcher per open facet in
parallel; a claim becomes a finding only when a check that runs as its own process finds its quote
and numbers on the page; a reviewer challenges weak facets, which run again; a researcher that lacks
a tool forges one under a policy and a measurement; the verified quotes become a knowledge graph;
and the report is refused until every sentence cites findings that state its numbers.

| File | What it holds |
| --- | --- |
| `sources.ts` | Five pages about a city that does not exist, and the `web_search` and `read_source` tools over them |
| `claims.ts` | The claim desk: `note_claim`, the check, promotion, and the view of verified findings |
| `crew.ts` | The planner, and one researcher per facet |
| `forge.ts` | Who may forge what, the probes a percent-change tool must pass, and one forge per member |
| `review.ts` | The reviewer, and the gate that reopens facets |
| `society.ts` | The elastic crew, the graph, the report and the ledger, end to end; `main` runs it live |
| `graph.ts` | The ontology, the knowledge graph from verified quotes, and the graph reach |
| `report.ts` | The writer and the report check |
| `live-model.ts` | The provider a live run uses, from `OMEGA_LIVE_MODEL` |

The rest is test plumbing: `scripted-model.ts` plays every agent in CI, `print.ts` turns a run into
lines, `show.ts` prints each output block of the page against the scripted model, and
`research-society.test.ts` checks everything with no key and no network.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only showcases/research-society       # every test, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/showcases/research-society/show.ts society  # also: report, ledger, trace
OMEGA_LIVE_MODEL=openai:gpt-4o-mini OPENAI_API_KEY=... \
  node --import tsx examples/docs/showcases/research-society/society.ts   # a real model
```

A live run calls the vendor and bills your account: about 30 model calls, and more when the
reviewer sends facets back. It stops after three rounds or 15 minutes.
