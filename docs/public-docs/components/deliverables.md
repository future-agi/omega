# Deliverables
<!-- page: type=core-component status=ready evidence=ci-replay applies-to=sdk -->

A deliverable is a finished work product an agent hands over: a document, a sheet, a slide deck, a site, a chart, a research report, a design, an image, a video, an audio clip or a small app. Omega stores each one under an id that is the hash of its content, so anyone who holds that id can check, with no network and no account, that the content is exactly what the id names.

<!-- glance -->
- **Import:** `import { createDeliverableRegistry, createDeliverableStore, docGenerator } from "@omega/core"`
- **Package:** `@omega/core`
- **Evidence:** tested in CI; the examples that call a model run against recorded replies
- **Run it:** `node scripts/docs/run-snippets.mjs --only gaps/gap-work/deliverables`
- **Every option:** [Deliverables options](deliverables-options.md)
<!-- /glance -->

## Why deliverables exist

When agents work together, the result of the work is usually a file that leaves the team: a brief for a manager, a sheet for finance, a deck for a meeting. Three things go wrong with a plain file. Nobody can tell whether it was edited after the agent made it. Nobody can re-create it from what the agent decided. And every agent formats it differently.

A deliverable fixes all three. The agent's work becomes a typed spec (the structure, not the HTML), the id is the SHA-256 of the kind and that spec, and the HTML is a pure function of the spec. Change one cell and the id changes, so a receiver who knows the id re-hashes the spec to check it.

## When to use

- **Work leaves the team as a file.** A brief, sheet or deck someone else must trust ([smallest example](#smallest-working-example)).
- **A model writes the document.** An engine turns a prompt into a typed spec ([Generate with a model](#generate-with-a-model)).
- **You revise a document.** Save the next version and compare it ([Edit in place and compare versions](#edit-in-place-and-compare-versions)).
- **The receiver checks it offline.** Share a receipt that verifies with no network ([Share a deliverable](#share-a-deliverable-that-verifies-offline)).
- **Research must end in a cited report.** Only checked claims become the doc ([a cited market brief](#complex-example-a-cited-market-brief)).

<details><summary>Source</summary>

Each linked example has a keyless test in CI that replays recorded vendor replies. The doc engine runs on a real model in `examples/docs/components/deliverables/deliverables.live.test.ts`: `OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=<key file> node --import tsx --test examples/docs/components/deliverables/deliverables.live.test.ts`. CI does not run it. A recorded run on Gemini 3.5 Flash through Vertex AI: the model wrote a brief titled "Migration Brief: Transitioning Core Job Queue from Cron to Durable Execution" with headings, paragraphs, a table and a list, stored under its `sha256-` id, and exported it as Markdown.

</details>

## When not to use

- **A scratch file inside one run.** Write it with the sandbox's file tools ([Sandbox](sandbox.md)).
- **A typed value your code reads.** Use [structured output](structured-output.md).
- **Facts an agent recalls later.** Store them in [memory](../memory/index.md).

## Smallest working example

Register an engine, create a deliverable, read it back:

<!-- include: examples/docs/gaps/gap-work/deliverables/smallest.ts#L3-L38 -->
```ts
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  computeDeliverableId,
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createPassthroughGenerator,
  createProviderFromModel
} from "@omega/core";

export async function main() {
  const registry = createDeliverableRegistry();
  registry.register(createPassthroughGenerator("doc")); // (1)

  const store = createDeliverableStore({
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "deliverables-")) }), // (2)
    registry,
    gemini: createProviderFromModel("openai:gpt-6-luna"), // (3)
    now: () => "2026-09-27T00:00:00.000Z"
  });

  const prompt = "Weekly status for the platform team";
  const created = await store.create({ kind: "doc", prompt });
  console.log(`id:     ${created.id}`);
  console.log(`title:  ${created.title}`);
  console.log(`html:   ${created.html?.length} bytes, no external files`);
  const recomputed = computeDeliverableId("doc", created.spec);
  console.log(`id is the content hash: ${recomputed === created.id}`);

  const read = await store.get(created.id); // (4)
  const file = await store.export(created.id);
  console.log(`read back: "${read.title}", exported as ${file.filename}`);
  return { created, read, file };
}
```

<!-- annotations -->
1. An engine for one kind. The passthrough engine turns the prompt into a small spec with no model call; real engines are below.
2. The store writes each spec and its HTML into a content-addressed artifact store on disk.
3. The model the engines drive. The passthrough engine does not call it.
4. `get` re-hashes the stored spec before it serves it, so a file changed on disk is refused, not served.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/deliverables/smallest.ts -->
```text
id:     sha256-060e8268ce1f22fe6970849c75090beac09a56af7629606620656d23a1218443
title:  Weekly status for the platform team
html:   1698 bytes, no external files
id is the content hash: true
read back: "Weekly status for the platform team", exported as weekly-status-for-the-platform-team.html
```

The store asked the registry for the `doc` engine, stored the spec it made, rendered one self-contained HTML document, and returned the id. Recomputing the id from the spec gives the same id, which is the whole check a receiver runs.

## Options

`createDeliverableStore` takes one options object. [Deliverables options](deliverables-options.md) explains every field of it, of `register`, of a create request and of the share functions, each with a tested example.

<!-- fields -->
| Name | Type | Default | Description |
| --- | --- | --- | --- |
| `artifactFs` | `ArtifactFS` | required | Where specs and HTML are stored, by content hash. `createArtifactFs({ root })` makes one on disk. |
| `registry` | `DeliverableRegistry` | required | The engine for each kind. |
| `gemini` | `ModelProvider` | required | The text model every engine's `generate` calls. Any provider works; the name is historical. |
| `image` | `ImageProvider` | none | Image generation for the `design` and `image` engines. Absent: they return the prompt without an image. |
| `video` | `VideoPort` | none | Video generation for the `video` engine. Absent: a storyboard without a clip. |
| `audio` | `AudioPort` | none | Speech or music for the `audio` engine. Absent: a script without a clip. |
| `fallback` | `DeliverableGenerator` | none | The engine for a kind with none registered. Absent: that kind is `unknown_kind`. |
| `index` | `DeliverableIndex` | in memory | Titles, run metadata, owners and version links. The default forgets them on restart. |
| `now` | `() => string` | the clock | The `createdAt` time recorded outside the hashed spec. |

## The engine contract

An engine is a `DeliverableGenerator`: three functions for one kind.

| Function | What it does | Pure |
| --- | --- | --- |
| `generate({ prompt, options }, deps)` | Asks the model in `deps.gemini` for a typed spec, and uses `deps.image`, `deps.video` or `deps.audio` when the engine makes media | No |
| `render(spec, { theme })` | Turns the spec into one self-contained HTML document, light or dark | Yes |
| `export(spec, format)` | Optional. Turns the spec into a file such as `.pptx`, `.xlsx`, `.csv` or `.md` | Yes, except PDF |

The store keeps what `generate` returned as the spec. You get back a `DeliverableArtifact`: `id`, `kind`, `title`, `spec`, `html` and `meta`, which holds the time, the task, the model and the prompt. The store keeps `meta` in the index, outside the hash, so the same spec made twice has one id.

<details><summary>Source</summary>

The contract (`packages/core/src/harness-os/deliverables/types.ts:187-215`); the registry and its `duplicate_kind` refusal (`packages/core/src/harness-os/deliverables/registry.ts:48-80`); the id derivation (`packages/core/src/harness-os/deliverables/store.ts:471-473`, `packages/core/src/harness-os/deliverables/share.ts:48-51`); re-hashing on read (`packages/core/src/harness-os/deliverables/store.ts:591-649`); the passthrough engine (`packages/core/src/harness-os/deliverables/passthrough.ts:28-46`).

</details>

## The eleven engines

Every engine calls the text model once in `generate` to write its spec; none of them makes a spec without a model. Four engines can also make media, and without the media port they still return a spec with the prompt and the plan, marked as having no media.

| Kind | Import | The model writes | Media port | Exports |
| --- | --- | --- | --- | --- |
| `deck` | `deckGenerator` | Slides with layouts and notes | none | `html`, `pptx` |
| `site` | `siteGenerator` | A multi-section page | none | `html` |
| `sheet` | `sheetGenerator` | Typed columns, rows and formulas | none | `csv`, `xlsx`, `json`, `html` |
| `viz` | `vizGenerator` | Charts of the given numbers | none | `svg`, `html`, `json` (PNG is drawn in a browser) |
| `doc` | `docGenerator` | Headings, prose, lists, tables, callouts | none | `md`, `html`; PDF with a renderer you inject |
| `research` | `researchGenerator` | A structured research report | none | `md`, `html`; PDF with a renderer you inject |
| `design` | `designGenerator` | A design concept and image prompts | `image` | `png`, `html` |
| `image` | `imageGenerator` | An art-directed image prompt | `image` | `png`, `jpg`, `webp`, `html` |
| `video` | `videoGenerator` | A storyboard and shot prompts | `video` | `mp4`, `html` |
| `audio` | `audioGenerator` | A script or a music direction | `audio` | `mp3`, `html` |
| `app` | `appGenerator` | A small single-page app | none | `html` |

Two ways make a deliverable without a model: the passthrough engine, and a spec you build yourself (the next sections). [Media generation](../integrations/models/media-generation.md) covers the media ports.

<details><summary>Source</summary>

The `generate` of each engine: `packages/core/src/harness-os/deliverables/deck/generator.ts:35`, `packages/core/src/harness-os/deliverables/site/generator.ts:102`, `packages/core/src/harness-os/deliverables/sheet/generator.ts:42`, `packages/core/src/harness-os/deliverables/viz/generator.ts:45`, `packages/core/src/harness-os/deliverables/doc/generator.ts:43`, `packages/core/src/harness-os/deliverables/research/generator.ts:43`, `packages/core/src/harness-os/deliverables/design/generator.ts:41-50`, `packages/core/src/harness-os/deliverables/image/generator.ts:50-69`, `packages/core/src/harness-os/deliverables/video/generator.ts:52-58`, `packages/core/src/harness-os/deliverables/audio/generator.ts:43-49`, `packages/core/src/harness-os/deliverables/app/generator.ts:108`. The exports: `packages/core/src/harness-os/deliverables/deck/generator.ts:26`, `packages/core/src/harness-os/deliverables/sheet/export.ts:24`, `packages/core/src/harness-os/deliverables/viz/export.ts:39-57`, `packages/core/src/harness-os/deliverables/doc/export.ts:40-61`, `packages/core/src/harness-os/deliverables/research/export.ts:41-62`, `packages/core/src/harness-os/deliverables/site/generator.ts:115-117`, `packages/core/src/harness-os/deliverables/app/generator.ts:120-122`, `packages/core/src/harness-os/deliverables/design/generator.ts:96-108`, `packages/core/src/harness-os/deliverables/image/generator.ts:91-103`, `packages/core/src/harness-os/deliverables/video/generator.ts:83-90`, `packages/core/src/harness-os/deliverables/audio/generator.ts:78-85`. The HTML fallback for every kind (`packages/core/src/harness-os/deliverables/store.ts:326-350`).

</details>

## What a sheet file holds

An exported `.xlsx` file holds the same values as the preview, and Excel, LibreOffice and Google Sheets can calculate with them:

- **Amounts.** The currency and the decimals come from `unit` and `decimals` of the column. `unit` can be the sign, the code or the name of a currency: `€`, `EUR` or `Euro`; up to 40 characters of it are shown. Without `unit`, or with one that begins with `per` or `/`, an amount shows the currency written in its cells, else none. Any other unit, such as `million`, is shown as it is, and one without a letter or a currency sign, such as `-`, is not shown.
- **Amounts written as text.** `1.234,56`, `1,234.56`, `1 234,56` and `12,34,567.89` are read as numbers, `7 EUR` too in a column of euros, and `8%` is 0.08 in every formula. An amount in another currency than its column stays text, and the preview, a "Notes" tab in the file and the end of the CSV file say that sums leave it out. `1,234` is 1234; beside a decimal comma such as `10,5` a note says that it can also mean 1.234. `1.234` is 1234 beside `10,5` or `1.234.567`; alone it is 1.234, with a note that it can also mean 1234. In a column of euros `2,500 EUR` is 2500, and beside `10,5` it stays text, with a note. `2.500 EUR` stays text, with a note, until another cell of its column shows which mark stands before the decimals. These notes are in the preview and in the "Notes" tab.
- **Dates.** A `date` column holds real dates, shown as they were written. A date that can mean two days, such as `03/04/2025`, stays text; write `2025-04-03`.
- **Formulas.** SUM, AVERAGE, MIN, MAX, COUNT, PRODUCT, ROUND, ABS, IF and IFERROR are computed. Other functions of a spreadsheet, such as SUMIF and VLOOKUP, formulas over another tab and joined texts longer than 32,767 characters, or after the first 20 million characters of them in a sheet (`&`, `<`, `>` and quotes count as six), are in the file without a value, and the program that opens the file computes them. The preview shows the formula, and the CSV file has it as text. A cell with a word, such as `-` or `n/a`, counts as 0 in a calculation, and so does the header of a column, also one such as `2025`. The file says `N(B3)` there, so Excel gives the same number; a formula over another tab has no `N()`, and Excel shows an error when the cell there holds a word. A formula that calculates with a text such as `200 (est.)`, or with a word in a `date` column, has no value, and a note names the text. A number written in a text column, such as `5` or `$1,200`, counts (`7 EUR` does not), with a note that a spreadsheet program may leave it out; give the column the type `number`. When a text column has amounts in several currencies, sums leave those amounts out, with a note. SUM and the others count TRUE as 1 and FALSE as 0, with a note that a spreadsheet program may leave them out, as Excel does; enter 1 and 0 to be sure. A column has one note at most, the most important one: with TRUE and `5` in one text column, it names only the `5`.
- **Text.** A text that begins with `=` and is no formula stays text. To keep `=1+1` as text, write `'=1+1`.
- **Size.** A tab holds 10,000 rows and 200 columns, and a sheet 50 tabs and 500,000 cells. When a generated sheet is larger, `leftOut` in its spec, the preview and the files say what was left out. `compare` takes specs up to 1 MB.

The file name that `export` returns keeps the letters of every language. An HTTP header does not take them as they are, so send `filename*=UTF-8''` followed by `encodeURIComponent(filename)` in `Content-Disposition`.

<details><summary>Source</summary>

The limits (`packages/core/src/harness-os/deliverables/sheet/normalize.ts:19-23`); the functions that are computed (`packages/core/src/harness-os/deliverables/sheet/formula.ts:442-445`) and the ones left to the spreadsheet program (`packages/core/src/harness-os/deliverables/sheet/formula.ts:451-474`); how amounts (`packages/core/src/harness-os/deliverables/sheet/numbers.ts:82-144`) and dates (`packages/core/src/harness-os/deliverables/sheet/dates.ts:43-64`) are read; the file name (`packages/core/src/harness-os/deliverables/file-name.ts:17-34`).

</details>

## Generate with a model

The `doc` engine sends one request with its JSON contract as the system message and your prompt, then repairs and normalizes the reply into a `DocSpec`:

<!-- include: examples/docs/gaps/gap-work/deliverables/engine.ts#L14-L38 -->
```ts
export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-6-luna") {
  const registry = createDeliverableRegistry();
  registry.register(docGenerator);
  const store = createDeliverableStore({
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "doc-engine-")) }),
    registry,
    gemini: createProviderFromModel(model), // (1)
    now: () => "2026-09-27T00:00:00.000Z"
  });

  const doc = await store.create({
    kind: "doc",
    prompt: "A one-page brief on moving our job queue from cron to durable runs",
    options: { docType: "brief", audience: "platform team", sections: 2 } // (2)
  });
  const spec = doc.spec as { blocks: { kind: string }[] };
  console.log(`title:  ${doc.title}`);
  console.log(`blocks: ${spec.blocks.map((block) => block.kind).join(", ")}`);
  console.log(`model:  ${doc.meta.model}`);

  const markdown = await store.export(doc.id, "md"); // (3)
  console.log(`export: ${markdown.filename}, ${markdown.mime}`);
  console.log(new TextDecoder().decode(markdown.bytes).split("\n")[0]);
  return doc;
}
```

<!-- annotations -->
1. Any `vendor:model` string. With a Vertex AI service account, `buildDeliverableGemini` makes a Gemini provider for all engines at once.
2. Engine options: the `doc` engine reads `docType`, `tone`, `audience` and `sections`. Each engine documents its own on [Deliverables options](deliverables-options.md).
3. An engine export. A format an engine's `export` does not have is `unsupported_format`. Asking for `html`, or any format from an engine with no `export` (such as the passthrough engine), returns the HTML.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/deliverables/engine-output.ts -->
```text
title:  From cron to durable runs
blocks: heading, paragraph, heading, list, callout
model:  openai:gpt-6-luna
export: from-cron-to-durable-runs.md, text/markdown; charset=utf-8
# From cron to durable runs
```

The test checks what the model was sent: one request, no tools, and the prompt with the genre. A scripted model plays the vendor here; the engine, the normalizer, the renderer and the store are real. Set `OMEGA_LIVE_MODEL` to run it on a real model.

### Files from the person's own data

An engine knows only the prompt and the options, not the conversation. Pass the table, letter or notes of the person in full as `source` in the `options` of `store.create`, for example `options: { source: tableAsText }`:

- **Only what was given.** The engine tells the model to copy names, numbers and dates exactly, to keep every row, and to leave a gap empty.
- **What is missing is named.** `spec.missing` lists it. `spec.leftOut` lists what one of the [limits](deliverables-options.md#engine-options) cut, such as the rows of a sheet after the 10,000th. The file shows both under its title. Put them into the answer of your tool.
- **Examples are marked.** `example: true`, or a prompt that asks for an example, a template or a demo, allows made-up values, and the title and a note say so.
- **Reports cite given sources.** The `research` engine opens no page. It lists a source only when its link or title is in the prompt or in `source`, takes any other web address (`http://`, `https://` or `www.`) out of the text, and says how many it took out.

This is a rule for the model and a check of its reply, not a proof: compare the numbers of an important file with your data.

## Edit in place and compare versions

Pass a `spec` instead of a prompt and the store saves it as is, with no model call. With `parentId`, the new spec becomes the next version of an existing one:

<!-- include: examples/docs/gaps/gap-work/deliverables/versions.ts#L24-L45 -->
```ts
  const budget = (hosting: number) => ({
    version: "omega-sheet-spec/v1",
    title: "Q4 budget",
    sheets: [{
      name: "Budget",
      columns: [{ header: "Line", type: "text" }, { header: "USD", type: "currency", unit: "$" }],
      rows: [["Hosting", hosting], ["Support", 1200], ["Total", "=SUM(B2:B3)"]]
    }]
  });
  const v1 = await store.create({ kind: "sheet", spec: budget(4000) });
  const v2 = await store.create({ kind: "sheet", spec: budget(3500), parentId: v1.id }); // (1)

  const history = await store.versions(v2.id);
  console.log(`versions: ${history.total}, root ${history.rootId === v1.id ? "is v1" : "?"}`);
  const diff = await store.compare({ baseId: v1.id, targetId: v2.id }); // (2)
  for (const change of diff.changes) {
    const { before, after } = change;
    console.log(`${change.operation} ${change.path}: ${before?.value} -> ${after?.value}`);
  }
  const csv = new TextDecoder().decode((await store.export(v2.id, "csv")).bytes);
  console.log(csv.trim().split("\n").at(-1));
  return { v1, v2, history, diff };
```

<!-- annotations -->
1. A new spec means a new id. The version link is kept in the index, not in the hashed spec.
2. `compare` reports each change as an RFC 6901 JSON Pointer with the old and new value.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/deliverables/versions.ts -->
```text
versions: 2, root is v1
replace /sheets/0/rows/0/1: 4000 -> 3500
Total,4700
```

The sheet engine computed the total from the formula when it exported the CSV. Saving a spec identical to its parent returns the parent instead of a new version.

## Share a deliverable that verifies offline

A share receipt carries the spec, its id and an attestation. The attestation is hashed over its own fields, links to the previous share's hash, and is signed with your secret when you give one:

<!-- include: examples/docs/gaps/gap-work/deliverables/share.ts#L14-L50 -->
```ts
export async function main() {
  const spec = { version: "omega-doc-spec/v1", title: "Launch checklist", blocks: [] };
  const artifact: ArtifactSharePayload = {
    id: computeDeliverableId("doc", spec), // (1)
    kind: "doc",
    title: spec.title,
    spec
  };

  const share = (sequence: number, previousHash: string, sharedAt: string) =>
    buildArtifactShareAttestation({
      shareId: `share-${sequence + 1}`, artifactId: artifact.id, kind: "doc", title: artifact.title,
      sharedAt, expiresAt: "2026-12-31T00:00:00.000Z", sequence, previousHash, secret: SECRET // (2)
    });
  const first = share(0, OMEGA_ARTIFACT_ATTESTATION_GENESIS, "2026-09-27T09:00:00.000Z");
  const second = share(1, first.hash, "2026-09-28T09:00:00.000Z"); // (3)
  const linked = second.previousHash === first.hash;
  console.log(`chain: ${linked ? "second share links to the first" : "broken"}`);

  const receipt = buildArtifactShareReceipt({
    artifact, attestation: second, sharedAt: second.sharedAt, expiresAt: second.expiresAt
  });
  const onDisk = JSON.stringify(receipt); // (4)

  const offline = verifyArtifactShareReceipt(JSON.parse(onDisk));
  const signed = verifyArtifactShareReceipt(JSON.parse(onDisk), { secret: SECRET });
  const wrongKey = verifyArtifactShareReceipt(JSON.parse(onDisk), { secret: "not-the-secret" });
  const forged = JSON.parse(onDisk);
  forged.attestation.sharedAt = "2026-01-01T00:00:00.000Z";
  const forgedCheck = verifyArtifactShareReceipt(forged);

  console.log(`offline check:        ok=${offline.ok}`);
  console.log(`with the secret:      ok=${signed.ok}, signature ${signed.signatureVerified}`);
  console.log(`with the wrong key:   ${wrongKey.violations.map((v) => v.code)}`);
  console.log(`edited share date:    ${forgedCheck.violations.map((v) => v.code)}`);
  return { first, second, receipt, offline, signed, wrongKey, forgedCheck };
}
```

<!-- annotations -->
1. The same derivation the store uses: SHA-256 of the key-sorted `{ kind, spec }` JSON.
2. With `secret`, the attestation carries an HMAC signature over its hash.
3. Each share names the hash of the one before it. Keep the attestations in order on your side and check each `previousHash` yourself: `verifyArtifactShareReceipt` checks one receipt, not the chain.
4. The receipt is plain JSON. Write it to a file, attach it to an email, or serve it from a link.

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/deliverables/share.ts -->
```text
chain: second share links to the first
offline check:        ok=true
with the secret:      ok=true, signature true
with the wrong key:   signature_mismatch
edited share date:    attestation_hash_mismatch,lifetime_mismatch
```

Anyone can run the first check: it needs only the receipt. The signature check needs your secret, so it tells you, not the receiver, that the share came from you.

<details><summary>Source</summary>

The attestation, its chain and its signature (`packages/core/src/harness-os/deliverables/share.ts:91-109`, `:285-287`); the receipt (`:155-170`); the offline verifier and its violation codes (`:175-276`). Edit in place, versions and compare (`packages/core/src/harness-os/deliverables/store.ts:265-276`, `:335-434`).

</details>

## Complex example: a cited market brief

Deliverables are where a team's work lands. Here a research agent written as a Markdown file fans out over five companies, every claim must point at a source page that was captured into the store, and only the claims that pass become a doc and a sheet. One company's model call fails and one source page cannot be fetched; the brief says what it left out and why.

The research and citation steps are on [Wide research](../orchestration/wide-research.md). This is the part that writes and shares the deliverables, from the claims that passed:

<!-- include: examples/docs/gaps/gap-work/market-brief/market-brief.ts#L96-L152 -->
```ts
  // (5) The bound claims become a doc and a sheet. Each id is the hash of its content.
  const registry = createDeliverableRegistry();
  registry.register(docGenerator);
  registry.register(sheetGenerator);
  const deliverables = createDeliverableStore({
    artifactFs: store,
    registry,
    gemini: createProviderFromModel(model),
    now: () => "2026-09-27T00:00:00.000Z"
  });
  const rows = bound.map((f) => [f.company, f.revenueMusd, f.source]);
  const sheet = await deliverables.create({ kind: "sheet", spec: {
    version: "omega-sheet-spec/v1",
    title: "2025 revenue by company",
    sheets: [{
      name: "Revenue",
      columns: [
        { header: "Company", type: "text" },
        { header: "Revenue", type: "currency", unit: "$", decimals: 0 },
        { header: "Source", type: "text" }
      ],
      rows: [...rows, ["Total", `=SUM(B2:B${rows.length + 1})`, ""]]
    }]
  } });
  const items = bound.map((f) => ({ text: `${f.company}: $${f.revenueMusd}M (${f.source})` }));
  const doc = await deliverables.create({ kind: "doc", spec: {
    version: "omega-doc-spec/v1",
    title: "Market brief: 2025 revenue",
    blocks: [
      { kind: "heading", level: 1, text: "What we found" },
      { kind: "list", items },
      { kind: "callout", tone: "warn", title: "Left out", text: [...failed, ...refused].join("; ") }
    ]
  } });
  const exported = await deliverables.export(sheet.id, "csv");
  const csv = new TextDecoder().decode(exported.bytes);
  const csvRows = csv.trim().split("\n").length - 1;
  console.log(`sheet: ${sheet.id.slice(0, 19)}… ${csvRows} rows as CSV`);
  console.log(`doc:   ${doc.id.slice(0, 19)}… "${doc.title}"`);

  // (6) Share the doc. Anyone who holds the id checks the receipt offline: no store, no network.
  const sharedAt = "2026-09-27T00:00:00.000Z";
  const attestation = buildArtifactShareAttestation({
    shareId: "share-1", artifactId: doc.id, kind: "doc", title: doc.title, sharedAt,
    expiresAt: "2026-10-27T00:00:00.000Z",
    sequence: 0,
    previousHash: OMEGA_ARTIFACT_ATTESTATION_GENESIS
  });
  const artifact = { id: doc.id, kind: doc.kind, title: doc.title, spec: doc.spec };
  const expiresAt = attestation.expiresAt;
  const receipt = buildArtifactShareReceipt({ artifact, attestation, sharedAt, expiresAt });
  const received = JSON.parse(JSON.stringify(receipt));
  console.log(`share: ok=${verifyArtifactShareReceipt(received).ok}`);
  received.artifact.spec.blocks[1].items[0].text = "Acme: $120M";
  const check = verifyArtifactShareReceipt(received);
  console.log(`edited copy: ok=${check.ok}, ${check.violations.map((v) => v.code).join(", ")}`);
  return { spec, sweep, binding, sheet, doc, receipt, check };
```

The whole run:

<!-- output-of: node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/gaps/gap-work/market-brief/market-brief-output.ts -->
```text
agent: market-analyst, tools wide_research + cite_source, risky actions require_approval, budget $2
research: 5 companies, 4 answered, failed: Delta
capture failed: https://ember.example/ir answered 404
citations: 3 bound, refused: Ember (dangling_citation)
sheet: sha256-83dc0109bd84… 4 rows as CSV
doc:   sha256-193e6e6d8ca5… "Market brief: 2025 revenue"
share: ok=true
edited copy: ok=false, content_address_mismatch, verification_claim_mismatch
```

The first line is the compiled spec. This example uses only the file's body and `model`; the tools, the approval rule and the $2 budget are declarations for a managed host, and nothing in this example applies or meters them.

Each part has its own page: the agent file on [Define agents in Markdown](../how-to/agents/define-agents-in-markdown.md), the fan-out on [Wide research](../orchestration/wide-research.md), and the citation check on [Work agent](work-agent.md). A scripted model plays the analyst and the source pages are recorded; the parser, the fan-out, the store, the citation check, the engines and the share check are the real runtime.

## How it behaves under failure

Every store error is a `DeliverableError` with a `code`:

| Code | When |
| --- | --- |
| `unknown_kind` | No engine is registered for the kind and there is no `fallback` |
| `duplicate_kind` | `register` for a kind that already has an engine, without `replace: true` |
| `invalid_request` | An unknown kind, an empty prompt with no `spec`, an id that is not `sha256-<64 hex>`, or `parentId` without `spec` |
| `not_found` | No stored spec has that id |
| `generation_failed` | The model call failed, its reply held no JSON the engine could read, a sheet or dashboard came back empty without naming what is missing, a generator returned no `{ title, spec }`, or `render` threw on the spec: in every case nothing is stored, `has(id)` is false and `get(id)` is `not_found` |
| `integrity_failed` | The stored spec file hashes to a value other than its id (edited or damaged on disk); not served |
| `unsupported_format` | The engine cannot export that format, such as PDF with no renderer or PNG for a `viz` |
| `lineage_conflict`, `invalid_lineage` | A `parentId` of another kind, or a version chain that is malformed or crosses roots |
| `payload_too_large` | A version list over 50, a chain over 256 versions, a compare over 1 MB of spec, or a spec over the artifact store's byte cap |

A spec file changed on disk is refused on `get` with a `DeliverableError` whose code is `integrity_failed`; a circular or BigInt spec is `invalid_request`. A share receipt does not throw for a bad receipt: `verifyArtifactShareReceipt` returns `ok: false` and the violations, and throws only for something that is not a share receipt at all.

<details><summary>Source</summary>

Error codes (`packages/core/src/harness-os/deliverables/errors.ts:9-29`); `generation_failed` wrapping (`packages/core/src/harness-os/deliverables/store.ts:280-296`, `:829-839`); the spec stored before `render` runs (`packages/core/src/harness-os/deliverables/store.ts:210-217`); the limits (`packages/core/src/harness-os/deliverables/store.ts:58-63`).

</details>

## Limits

> [!WARNING]
> **Limits.**
> - Every engine needs a text model to write its spec. Only the passthrough engine and a spec you build yourself work with no model.
> - The built-in helper that makes one provider for all engines, `buildDeliverableGemini`, and the image, video and audio providers are Vertex AI only. Any other `ModelProvider` works for the text model; other media services need an adapter you write.
> - A model reply is not byte-stable, so the same prompt run twice can give two ids. The guarantee is about the spec once it exists.
> - PDF export needs a headless-browser renderer you inject (`exportDocWith`); PNG export of a chart is drawn in a browser, not on the server.
> - The offline check proves a receipt is consistent with itself, not who made it. Someone who edits the spec and rebuilds the id and the attestation passes it. Compare the id with one you got from a trusted place, or check the HMAC signature, which needs the sharer's secret.
> - The plain offline check ignores `expiresAt` so it stays clock-free: pass `now` to `verifyArtifactShareReceipt` to get `expired` (at the sealed `expiresAt`, not after it), and `revokedShareIds` to get `revoked`. A receipt whose outer `sharedAt` or `expiresAt` differs from the sealed attestation reports `lifetime_mismatch`.
> - A spec the engine cannot render is refused before anything is stored: `render` runs first, so there is no spec and no index row left behind.
> - `verifyArtifactShareChain` checks a ledger of receipts for edited, removed, reordered, duplicated or wrongly signed entries.
> - The in-memory index forgets titles, owners and versions on restart; use `createFileDeliverableIndex` for anything you keep.

## Related

<!-- cards -->
- [Deliverables options](deliverables-options.md): every option, with a tested example.
- [Wide research](../orchestration/wide-research.md): research many items at once, then write the results up.
- [Work agent](work-agent.md): citation binding and the proof pack that carries deliverables.
- [Media generation](../integrations/models/media-generation.md): images, video and speech for the media engines.
<!-- /cards -->

## Next steps

<!-- cards -->
- [Define agents in Markdown](../how-to/agents/define-agents-in-markdown.md): write the agent that makes the deliverable as a file.
- [Verification](verification.md): checks that decide whether a deliverable is accepted.
<!-- /cards -->
