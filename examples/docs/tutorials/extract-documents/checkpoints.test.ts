// "Extract structured data from a pile of documents": one test per step. Each checks the step's
// Checkpoint lines and the effect the step adds, on what the model was shown as well as on what the
// extractor returned.
import assert from "node:assert/strict";
import { mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { createProviderFromModel, OmegaStructuredOutputError, type WideResearchReport } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { lastUserText, type RecordedRequest, withRoutedReplay } from "@future-agi/omega-core/testing";
import { PNG } from "../../how-to/models/hm1/send-images-and-files/check.ts";
import { createExtractor, DOCUMENTS, INSTRUCTIONS, INVOICE_FIELDS, invoiceOutput, type CheckedInvoice } from "./01-one-invoice.ts";
import { extractWithRepair, repairTurns } from "./02-repair.ts";
import { main as step3, skippedFiles, textFiles, toCsv } from "./03-extract-a-folder.ts";
import { textAndScans } from "./04-scanned-invoices.ts";
import { DATE_RULE, scoreFields } from "./05-score-the-fields.ts";
import { main as checkpoint, STEPS } from "./checkpoint.ts";
import { pathFromCommandLine, providerFromCommandLine } from "./model.ts";
import { DELIVERY_NOTE, GENERATED, MISMATCHED, SCAN } from "./pile.ts";
import { BY_NUMBER, LABELS, misreadNorthwind, REPAIR_NOTE, SCAN_PROMPT, standIn, userTexts } from "./replies.ts";

const lines = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.flatMap((call) => String(call.arguments[0]).split("\n"));

type Extracted = WideResearchReport<string, { invoice: CheckedInvoice; repairs: number }>;

/** The user message's content items of a Responses API request, as `type: text-or-url`. */
function userContent(request: RecordedRequest): string[] {
  const input = request.body.input as { role: string; content: string | Record<string, string>[] }[];
  const content = input.find((item) => item.role === "user")!.content;
  if (typeof content === "string") return [`text: ${content}`];
  return content.map((item) => `${item.type}: ${item.text ?? item.image_url}`);
}

/** The repair turn the runtime adds after a refused reply, for these errors. */
const repairTurn = (errors: string) =>
  `${REPAIR_NOTE} Structured output failed validation: ${errors}\n` +
  "Reply again with only the corrected JSON that matches the JSON Schema in your instructions. Do not wrap it in Markdown.";

const CONTRACT =
  "\n\nStructured output contract:\nDescription: One invoice, as printed. Amounts are numbers in the invoice currency." +
  "\n\nReturn only valid JSON matching this JSON Schema. Do not wrap it in Markdown.\n\n";

test("checkpoint 1: one invoice becomes checked JSON; the model is shown the schema runJson checks", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("1");
  const acme = LABELS["acme-inv-2041.txt"]!;
  assert.deepEqual(lines(log), JSON.stringify({ ...acme, lineItemsTotal: 52, totalMatches: true }, null, 2).split("\n"));
  assert.equal(requests.length, 1);
  const view = requests[0]!.view;
  assert.equal(view.system, INSTRUCTIONS + CONTRACT + JSON.stringify(invoiceOutput.schema), "the contract ends the prompt");
  assert.deepEqual(view.tools, [], "no tools are offered");
  assert.equal(lastUserText(view), readFileSync(join(DOCUMENTS, "acme-inv-2041.txt"), "utf8"));
  assert.deepEqual(Object.keys(requests[0]!.body).sort(), ["input", "instructions", "model", "stream", "text"]);
  const format = (requests[0]!.body.text as { format: Record<string, unknown> }).format;
  assert.deepEqual([format.type, format.name, format.strict], ["json_schema", "invoice-extractor", true], "OpenAI's native format");
  const native = format.schema as { properties: Record<string, Record<string, unknown>> };
  assert.equal(native.properties.vendor!.minLength, undefined, "strict mode takes no minLength, so the copy leaves it out");
  assert.equal((invoiceOutput.schema as typeof native).properties.vendor!.minLength, 1, "runJson still checks it");
  assert.deepEqual((result as { json: unknown }).json, acme, "json is the reply; value adds what parse computed");
});

test("checkpoint 2: a reply the Zod rule refuses gets a repair turn in the same conversation", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("2");
  const refusal = "$.lineItems[2]: costs 10140, more than the invoice total 155.4";
  assert.deepEqual(lines(log), [
    "reply refused; the model was sent:",
    ...repairTurn(refusal).split("\n").map((line) => `  ${line}`),
    "reply 2 accepted: NW-0193, 3 lines, 155.4 EUR"
  ]);
  assert.equal(requests.length, 2);
  const text = readFileSync(join(DOCUMENTS, "northwind-inv-0193.txt"), "utf8");
  const northwind = LABELS["northwind-inv-0193.txt"]!;
  assert.deepEqual(requests[1]!.view.messages, [
    { role: "user", text },
    { role: "assistant", text: JSON.stringify(misreadNorthwind(northwind)) },
    { role: "user", text: repairTurn(refusal) }
  ], "the document, the refused reply, then the errors");
  for (const request of requests) {
    assert.equal(request.view.system, INSTRUCTIONS + CONTRACT + JSON.stringify(invoiceOutput.schema), "the model sees step 1's schema, not the rule");
  }
  assert.deepEqual(requests[1]!.body.text, requests[0]!.body.text, "the repair turn keeps the native format");
  const { invoice, repairs } = result as { invoice: CheckedInvoice; repairs: number };
  assert.equal(repairs, 1);
  assert.deepEqual({ ...invoice, lineItemsTotal: undefined, totalMatches: undefined },
    { ...northwind, lineItemsTotal: undefined, totalMatches: undefined });
  assert.equal(invoice.totalMatches, true, "the value is step 1's checked invoice");
});

test("runJson selects a schema-valid invoice from prose or several fenced candidates", async () => {
  const invoice = LABELS["acme-inv-2041.txt"]!;
  for (const text of [
    `See [1]. The invoice is ${JSON.stringify(invoice)}.`,
    `First draft:\n\`\`\`json\n{"vendor":""}\n\`\`\`\nFinal:\n\`\`\`json\n${JSON.stringify(invoice)}\n\`\`\``
  ]) {
    const { result, requests } = await withRoutedReplay(MODELS.openai, () => ({ text }), () =>
      createExtractor(createProviderFromModel(MODELS.openai)).runJson<CheckedInvoice>("Invoice INV-2041"));
    assert.deepEqual(result.json, invoice);
    assert.equal(result.value.totalMatches, true);
    assert.equal(requests.length, 1, "extraction needs no repair turn");
  }
});

test("step 2: a second refused reply throws OmegaStructuredOutputError; maxRepairs sets the turns; a vendor error is not repaired", async () => {
  const misread = () => ({ text: JSON.stringify(misreadNorthwind(LABELS["northwind-inv-0193.txt"]!)) });
  const extractor = () => createExtractor(createProviderFromModel(MODELS.openai));
  const twice = await withRoutedReplay(MODELS.openai, misread, () =>
    extractWithRepair(extractor(), "Invoice NW-0193").then(() => undefined, (error: unknown) => error));
  assert.ok(twice.result instanceof OmegaStructuredOutputError);
  assert.equal(twice.result.message, "Structured output failed validation: $.lineItems[2]: costs 10140, more than the invoice total 155.4");
  assert.deepEqual([twice.result.kind, twice.result.repairs], ["validation", 1]);
  assert.equal(twice.requests.length, 2, "one repair turn by default");

  const thrice = await withRoutedReplay(MODELS.openai, misread, () =>
    extractWithRepair(extractor(), "Invoice NW-0193", 2).catch((error: OmegaStructuredOutputError) => error.repairs));
  assert.equal(thrice.result, 2);
  assert.equal(thrice.requests.length, 3, "maxRepairs: 2 makes two repair turns");

  const prose = await withRoutedReplay(MODELS.openai, () => ({ text: "The invoice total is 52 dollars." }), () =>
    extractWithRepair(extractor(), "Invoice INV-2041").catch((error: OmegaStructuredOutputError) => error.kind));
  assert.equal(prose.result, "parse", "a reply with no JSON is repaired too, then refused");
  assert.equal(prose.requests.length, 2);

  const refused = await withRoutedReplay(MODELS.openai, () => ({ status: 400, message: "Invalid request." }), () =>
    extractWithRepair(extractor(), "Invoice INV-2041").catch((error: unknown) => error));
  assert.ok(!(refused.result instanceof OmegaStructuredOutputError));
  assert.equal(refused.requests.length, 1, "a vendor error is thrown at once, not repaired");
});

test("step 2: a refused scan is repaired in the same conversation, so the image goes again", async () => {
  let first = true;
  const { result, requests } = await withRoutedReplay(MODELS.openai, (view) => {
    if (!first) return standIn(view);
    first = false;
    return { text: JSON.stringify({ ...LABELS["acme-inv-2041.txt"], vendor: "" }) };
  }, async () => {
    const scan = [{ type: "text" as const, text: SCAN_PROMPT }, { type: "image" as const, mimeType: "image/png", data: PNG }];
    return extractWithRepair(createExtractor(createProviderFromModel(MODELS.openai)), scan);
  });
  assert.equal(result.repairs, 1);
  assert.deepEqual(repairTurns(result.run), [repairTurn("$.vendor must be at least 1 character(s)")],
    "minLength is checked by runJson, though the native copy leaves it out");
  const second = requests[1]!.body.input as { role: string }[];
  assert.deepEqual(second.map((item) => item.role), ["user", "assistant", "user"], "the scan, the refused reply, the errors");
  assert.deepEqual(userContent(requests[1]!), [`input_text: ${SCAN_PROMPT}`, `input_image: data:image/png;base64,${PNG}`],
    "the scan's message is sent again, image included");
});

test("checkpoint 3: fifty files, one call each; a failed file keeps its place and stops nothing", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("3");
  assert.deepEqual(lines(log), [
    "50 files: 49 extracted, 1 failed",
    `failed: ${DELIVERY_NOTE.file}: Structured output failed validation: $.lineItems must have at least 1 item(s)`,
    `total differs from its lines: ${MISMATCHED}`,
    "extracted after a repair: northwind-inv-0193.txt",
    "wrote 49 rows to invoices.csv"
  ]);
  const report = result as Extracted;
  const files = report.results.map((item) => item.item);
  assert.deepEqual(files, [...files].sort(), "results come back in file order");
  assert.equal(files.length, 50);
  assert.equal(report.results.find((item) => item.item === DELIVERY_NOTE.file)!.error?.startsWith("Structured output"), true);

  // 46 generated + acme + brightline, one call each; the delivery note and NW-0193, two each.
  assert.equal(requests.length, 52);
  const markers = [...BY_NUMBER.keys(), "Delivery note DN-5581"];
  for (const request of requests) {
    const found = markers.filter((marker) => userTexts(request.view).join("\n").includes(marker));
    assert.equal(found.length, 1, "each request carries exactly one document");
  }
  const repairs = requests.filter((request) => userTexts(request.view).some((text) => text.startsWith(REPAIR_NOTE)));
  assert.equal(repairs.length, 2, "one repair turn each for NW-0193 and the delivery note");

  const csv = toCsv(report.results).trimEnd().split("\n");
  assert.equal(csv.length, 50, "a header and 49 rows");
  assert.equal(csv[0], "file,vendor,invoiceNumber,issueDate,currency,total,totalMatches");
  assert.ok(csv.includes("brightline-inv-7730.txt,Brightline Print Ltd,BL-7730,2026-03-04,GBP,240,true"),
    "the misread date passes every check of this step");
  const quoted = GENERATED.find((each) => each.invoice.vendor.includes(","))!;
  assert.ok(csv.some((row) => row.startsWith(`${quoted.file},"Smith, Jones & Co",`)), "a comma in a value is quoted");
});

test("step 3: a reader decides which files are documents", () => {
  assert.equal(textFiles.accepts("labels.json"), false);
  assert.equal(textFiles.accepts(SCAN), false);
  assert.equal(textAndScans.accepts("SCAN.JPG"), true);
  assert.equal(textAndScans.accepts("labels.json"), false);
});

test("step 3: a file the reader does not accept is named, not dropped without a word", async (t) => {
  const dir = mkdtempSync(join(tmpdir(), "extract-skip-"));
  try {
    writeFileSync(join(dir, "a.pdf"), "%PDF");
    writeFileSync(join(dir, "b.txt"), "Invoice");
    assert.deepEqual(await skippedFiles(dir, textFiles), ["a.pdf"]);
    const log = t.mock.method(console, "log", () => {});
    mkdirSync(join(dir, "pdfs"));
    writeFileSync(join(dir, "pdfs", "c.pdf"), "%PDF");
    await step3(createProviderFromModel(MODELS.openai), join(dir, "pdfs"), join(dir, "out.csv"));
    assert.ok(lines(log).some((line) => line.includes("skipped c.pdf")), "the PDF is named as skipped");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the schema has a way out for a currency it does not list, and instructions that forbid inventing a line", () => {
  assert.deepEqual((INVOICE_FIELDS.currency as { enum: string[] }).enum, ["USD", "EUR", "GBP", "OTHER"]);
  assert.match(INSTRUCTIONS, /not an invoice/);
  assert.match(INSTRUCTIONS, /OTHER/);
});

test("checkpoint 4: a scan goes in the same user message as an image part, next to one line of text", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests } = await checkpoint("4");
  const dataUrl = `data:image/png;base64,${PNG}`;
  assert.deepEqual(lines(log), [
    "acme-inv-2041.txt        INV-2041 52 USD",
    "brightline-inv-7730.txt  BL-7730 240 GBP",
    "northwind-inv-0193.txt   NW-0193 155.4 EUR",
    "scan-inv-3310.png        INV-3310 118.4 EUR",
    "the scan went to api.openai.com as one user message:",
    `  input_text   ${SCAN_PROMPT}`,
    `  input_image  ${dataUrl.slice(0, 40)}... (${dataUrl.length} characters)`
  ]);
  const scans = requests.filter((request) => JSON.stringify(request.body).includes("input_image"));
  assert.equal(scans.length, 1);
  assert.deepEqual(userContent(scans[0]!), [`input_text: ${SCAN_PROMPT}`, `input_image: ${dataUrl}`]);
  assert.equal(requests.length, 5, "three texts, one repair, one scan");
});

test("checkpoint 5: the labels catch a wrong date the schema let through; the date rule fixes it", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await checkpoint("5");
  const rows = (issueDate: string) => [
    "vendor         3/3",
    "invoiceNumber  3/3",
    issueDate,
    "currency       3/3",
    "lineItems      3/3",
    "total          3/3"
  ];
  assert.deepEqual(lines(log), [
    "with the instructions of step 1:",
    ...rows('issueDate      2/3  brightline-inv-7730.txt: "2026-03-04", label "2026-04-03"'),
    "score 0.944, bar 1: fail",
    "with the date rule added to them:",
    ...rows("issueDate      3/3"),
    "score 1.000, bar 1: pass"
  ]);
  const [before, after] = result as { passed: boolean }[];
  assert.deepEqual([before!.passed, after!.passed], [false, true]);
  assert.equal(requests.length, 8, "two runs over three files, each with one repair");
  assert.ok(requests.slice(4).every((request) => request.view.system.includes(DATE_RULE)));
  assert.ok(requests.slice(0, 4).every((request) => !request.view.system.includes(DATE_RULE)));
  assert.deepEqual(Object.keys(STEPS), ["1", "2", "3", "4", "5"]);
});

test("step 5: a file with no extraction scores every one of its fields as a miss", () => {
  const empty = { total: 0, succeeded: 0, failed: 0, results: [] };
  const { rows, score } = scoreFields(empty, { "a.txt": LABELS["acme-inv-2041.txt"]! });
  assert.equal(score, 0);
  assert.equal(rows[0]!.misses[0], 'a.txt: undefined, label "ACME Parts Ltd"');
});

test("the stand-in model has no reply for a document it does not know", () => {
  assert.throws(() => standIn({ wire: "responses", model: "gpt-6-luna", stream: true, system: "", tools: [], messages: [{ role: "user", text: "Invoice X-1" }], toolResults: [] }),
    /no reply for: Invoice X-1/);
});

test("model.ts: a vendor:model argument picks the provider, any other argument is a path", () => {
  const keys = { OPENAI_API_KEY: "sk-test", ANTHROPIC_API_KEY: "sk-test" };
  assert.equal(providerFromCommandLine(["node", "step.ts"], keys).id, MODELS.openai);
  assert.equal(providerFromCommandLine(["node", "step.ts", "./scans", MODELS.anthropic], keys).id, MODELS.anthropic);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], {}), /needs OPENAI_API_KEY\. Set it, or pass another vendor:model id/);
  assert.throws(() => providerFromCommandLine(["node", "step.ts"], { OMEGA_LIVE_VERTEX: "1" }), /OMEGA_LIVE_VERTEX=1 needs OMEGA_VERTEX_CREDS .* Set it, or pass another vendor:model id/);
  // OMEGA_LIVE_MODEL names the model when the command line does not; an argument wins over it and over OMEGA_LIVE_VERTEX.
  assert.equal(providerFromCommandLine(["node", "step.ts"], { ...keys, OMEGA_LIVE_MODEL: MODELS.anthropic }).id, MODELS.anthropic);
  assert.equal(providerFromCommandLine(["node", "step.ts", "./scans", MODELS.anthropic], { ...keys, OMEGA_LIVE_VERTEX: "1" }).id, MODELS.anthropic);
  assert.equal(pathFromCommandLine(["node", "step.ts", MODELS.anthropic, "./scans"]), "./scans");
  assert.equal(pathFromCommandLine(["node", "step.ts"]), undefined);
});
