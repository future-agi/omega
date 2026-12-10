# Extract documents: the code of the tutorial

The code of [Extract structured data from a pile of documents](../../../../docs/public-docs/tutorials/extract-documents.md).
Each step file is a complete program that imports the steps before it:

| File | What it adds |
| --- | --- |
| `01-one-invoice.ts` | The invoice schema, an extractor agent that carries it, and `app.runJson` on one file |
| `02-repair.ts` | `extractWithRepair`: step 1's contract plus a Zod rule; `runJson` gives a refused reply one repair turn |
| `03-extract-a-folder.ts` | `extractFolder`: every document in a folder, four at a time, and a CSV table |
| `04-scanned-invoices.ts` | A reader that sends PNG and JPEG scans as image parts |
| `05-score-the-fields.ts` | `scoreFields`: every field against `documents/labels.json`, with a pass bar |
| `documents/` | Three sample invoices and the labels a person checked for them |
| `challenges/` | The solutions to the page's challenges, with their tests |

The rest is test plumbing: `checkpoint.ts` prints each step's Checkpoint against a stand-in model,
`replies.ts` is that stand-in, `pile.ts` writes the fifty files of step 3 and the scan of step 4,
and `checkpoints.test.ts` checks every step. `model.ts` picks the provider when you run a step file
yourself.

## Run it

From the repository root, after `pnpm install && pnpm build`:

```sh
pnpm docs:snippets --only tutorials/extract-documents    # every Checkpoint, with no API key
node --import tsx --import ./examples/docs/_shared/preload.ts \
  examples/docs/tutorials/extract-documents/checkpoint.ts 3   # one step's Checkpoint
OPENAI_API_KEY=... node --import tsx examples/docs/tutorials/extract-documents/04-scanned-invoices.ts ./my-invoices
```

A step file run directly calls the vendor and bills your account: one model call per document, and
one more for each repair turn. Pass another `vendor:model` id as an argument, or set
`OMEGA_LIVE_VERTEX=1` and `OMEGA_VERTEX_CREDS` for Vertex AI. Any other argument is the file
(steps 1 and 2) or the folder (steps 3 to 5) to read. Step 5's folder needs its own `labels.json`;
with no folder, it scores the sample documents.

## Use it as a template

To extract your own documents, copy the five step files and `model.ts` into your project, then:

- Replace `INVOICE_FIELDS`, `Invoice` and the `parse` check of `01-one-invoice.ts` with your own
  fields, the Zod rule of `02-repair.ts` with rules of your own (or drop it and use `invoiceOutput`),
  and `documents/labels.json` with labels for a sample of your own files.
- `02-repair.ts` imports `zod/v4`, which Zod 3.25 and Zod 4 both have. A checkout of this repository
  has it; elsewhere, add `zod` to your project.
- The step files import `@omega/core`, which is not published to npm. Keep your copy in a folder
  inside a built checkout of this repository, where that name resolves. Outside a checkout the
  import fails with `ERR_MODULE_NOT_FOUND`
  ([Installation](../../../../docs/public-docs/get-started/installation.md#your-own-agent-file-source-checkout-or-npm)).
- The tests replay the model with `withRoutedReplay` from `@omega/core/testing`, take the model
  ids from `examples/docs/_shared/models.ts`, and import two helpers of another docs page.
