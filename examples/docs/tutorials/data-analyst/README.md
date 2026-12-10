# Data analyst: the code of the tutorial

The code of [Build a data analyst that charts a CSV](../../../../docs/public-docs/tutorials/data-analyst.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `sales.csv` | The sample data: orders and revenue per month for three regions |
| `01-load-the-csv.ts` | `importCsv`: a CSV file into a typed SQLite table, read back read-only |
| `02-ask-questions.ts` | An analyst with `describe_table` and a read-only `run_query` |
| `03-draw-a-chart.ts` | `draw_chart`: a query's rows through the `viz` deliverable engine into a store |
| `04-check-the-figures.ts` | `draw_chart` again, keeping only charts whose every point matches a row |
| `05-analyst.ts` | The analyst from the command line, writing each chart as SVG and HTML |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against recorded model
replies, `replies.ts` holds those replies, and `checkpoints.test.ts` checks every step. `model.ts`
picks the provider when you run a step file yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/data-analyst     # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/data-analyst/checkpoint.ts 4   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/data-analyst/05-analyst.ts \
  "Which region grew the most? Chart it." path/to/your.csv
```

A step file run directly calls the vendor and bills your account. Steps 2 to 4 use OpenAI. To
`05-analyst.ts`, pass another `vendor:model` id after the question (before or after the CSV file),
or set `OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI. The files it makes go to
`.omega/data-analyst/`.

## Use it as a template

To start your own analyst from this one, copy the step files `01-load-the-csv.ts` to
`05-analyst.ts` and `model.ts` into your project, then:

- Replace `sales.csv` with your data, or pass your CSV file on the command line. The table is
  named after the file, and `importCsv` types each column from its values.
- Change `chartFindings` in `04-check-the-figures.ts` to fit your data: compare within a tolerance
  for measured values, or check a KPI tile you compute yourself.
- The step files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
- The tests replay the model with `withReplay` and `replyExchange` from `@omega/core/testing` and take the
  model ids from `examples/docs/_shared/models.ts`: replace `MODELS` with your own model ids.
