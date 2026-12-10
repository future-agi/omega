# Document Q&A: the code of the tutorial

The code of [Answer questions over your documents](../../../../docs/public-docs/tutorials/document-qa.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `docs/` | The company's documents: a Markdown handbook, a CSV office list and an HTML page |
| `01-ingest.ts` | Ingests the three documents into one company's memory, in a `FileMemoryStore` |
| `02-ask.ts` | A Q&A agent that recalls the company's chunks, and resolves its citations to sources |
| `03-explain.ts` | Explains the recall, one score term at a time |
| `04-search-tool.ts` | Retrieval as a tool: the model searches the documents itself |
| `05-take-down.ts` | Erases every chunk of one document, and checks that nothing is left |
| `06-by-meaning.ts` | Recall by meaning: the same documents in a `SqliteVectorMemoryStore` with an embedder |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies (a reply that cites a chunk is computed from what the
model was shown, because chunk ids are new on every run), and `checkpoints.test.ts` checks every
step. `embeddings-stand-in.ts` is a server on 127.0.0.1 that answers step 6's embedding requests
the way Ollama does, with hand-made vectors: one number per concept in a small table, not a
model's output. `model.ts` picks the provider, and step 6's embedder, when you run a step file
yourself. `run-as-program.test.ts` runs every step file that way, with no key, and checks that each
one gets as far as its first model call, which the docs preload's network guard stops.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/document-qa     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/document-qa/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/document-qa/04-search-tool.ts
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/document-qa/06-by-meaning.ts --embedder=openai
```

A step file run directly calls the vendor and bills your account. Pass another `vendor:model` id
as the first argument, or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI. Step 6
also embeds: `--embedder=ollama` (the default: `nomic-embed-text` on a local Ollama server),
`--embedder=openai` or `--embedder=vertex`. Each run uses new store files in a temporary directory.

## Use it as a template

To start your own document Q&A from this one, copy `docs/`, the step files `01-ingest.ts` to
`06-by-meaning.ts` and `model.ts` into your project, then:

- Put your own files in `docs/` and name them in `ingestDocuments`. Give `openStore` a path that
  lasts, so that you ingest once and answer many times. For recall by meaning, split
  `buildVectorStore`: open the SQLite file on every start, and ingest and call `indexVectors()`
  only when the documents change, because `put` does not embed.
- Replace the fixed `acme` tenant with the company of the signed-in user, on every run.
- The step files import `@omega/core` and `@omega/memory`, which are not published to npm: your
  project needs them from a built checkout of this repository.
- The tests replay the model with `installReplayFetch` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
