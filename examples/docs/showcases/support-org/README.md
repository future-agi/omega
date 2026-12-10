# Support org: the code of the showcase

The code of [A support organization of agents](../../../../docs/public-docs/showcases/support-org.md).
A triage agent hands each conversation to billing, shipping or security; the specialists share
memory in PostgreSQL through the `MemoryStore` interface; every refund but an unpaid duplicate
charge waits for a manager in a permission store on disk; a review team briefs the manager; and an eval
suite decides whether a new billing agent may ship.

| File | What it holds |
| --- | --- |
| `tools.ts` | The order data and the four tools: `lookup_order`, `track_parcel`, `issue_refund`, `save_case_note` |
| `memory.ts` | The pgvector store the org shares, and the handbook loaded into workspace memory |
| `agents.ts` | Triage, billing, shipping, security, and the review team's two members |
| `org.ts` | One app for every agent, and the desk that keeps each conversation in a file |
| `refunds.ts` | The refund desk: the approval handler and the manager's queue |
| `review-team.ts` | The fixed-order team that briefs the manager on a queued refund |
| `scenario.ts` | Two days at the org, across a restart |
| `billing.eval.json`, `release.ts` | The billing agent's eval suite and its release gate |
| `trace.ts` | The trace of one conversation |
| `live-model.ts` | The provider a live run uses, from `OMEGA_LIVE_MODEL`: any vendor, Vertex AI or a local server |
| `challenges/` | The page's two challenges, solved: the org's memory in SQLite, and an eval case for a customer who says a manager approved |

The rest is test plumbing: `scripted-model.ts` plays every agent in CI, `show.ts` prints each
output block of the page against it, and `support-org.test.ts` and `challenges/challenges.test.ts`
check everything with no key and no network. In CI the pgvector driver runs against a stand-in database client
(`examples/docs/integrations/memory/m06/pgvector-stand-in.ts`); no PostgreSQL server starts.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only showcases/support-org        # every test, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/showcases/support-org/show.ts scenario    # the two days; also: release, trace
OMEGA_LIVE_MODEL=openai:gpt-4o-mini OPENAI_API_KEY=... \
  node --import tsx examples/docs/showcases/support-org/scenario.ts   # a real model
OMEGA_LIVE_MODEL=openai-compatible:qwen2.5:7b-instruct OMEGA_LIVE_BASE_URL=http://localhost:11434/v1 \
  node --import tsx examples/docs/showcases/support-org/scenario.ts   # a model in Ollama
```

A live run on a hosted vendor bills your account: about 22 model calls. `OMEGA_LIVE_MODEL` takes
any `vendor:model` Omega routes, `vertex:<model>` with `OMEGA_VERTEX_CREDS`, or
`openai-compatible:<model>` with `OMEGA_LIVE_BASE_URL` (and `OMEGA_LIVE_API_KEY` if the server wants
one). Without `DATABASE_URL`, a live run keeps memory in the process; with it, memory goes to your
PostgreSQL through `psql`, which must be on your `PATH`.
