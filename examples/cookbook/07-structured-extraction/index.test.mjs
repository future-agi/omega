// Keyless test for cookbook 07. Run: node --test examples/cookbook/07-structured-extraction/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { runAgent } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import {
  INVOICE_TEXT,
  classifyDocument,
  createInvoiceApp,
  createModel,
  documentKindOutput,
  extractInvoice,
  invoiceOutput
} from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const GOOD = {
  vendor: "ACME Parts Ltd",
  invoiceNumber: "INV-2041",
  issueDate: "2026-03-12",
  currency: "USD",
  lineItems: [
    { description: "Widget", quantity: 3, unitPrice: 12.5 },
    { description: "Gadget", quantity: 2, unitPrice: 7.25 }
  ],
  total: 52
};
const systemOf = (request) => request.messages.find((message) => message.role === "system").content;
const userOf = (request) => request.messages.findLast((message) => message.role === "user").content;
const appWith = (...turns) => {
  const model = scriptedModel({ id: "scripted-invoices", turns });
  return { model, app: createInvoiceApp(model) };
};

test("the first reply is rejected by the schema, the repair is accepted, and parse adds the checked total", async () => {
  const model = createModel();
  const { invoice, json, attempts } = await extractInvoice(createInvoiceApp(model));

  assert.equal(model.calls, 2);
  assert.deepEqual(attempts, [
    {
      attempt: 1,
      ok: false,
      error: 'Structured output failed validation: $.currency must be one of ["USD","EUR","GBP"]; $.lineItems[0].quantity must be integer, received string'
    },
    { attempt: 2, ok: true }
  ]);

  // The model was shown the contract in its system prompt, with the exact schema runJson validates.
  const system = systemOf(model.requests[0]);
  assert.ok(system.startsWith("Extract the invoice the user pastes."));
  assert.ok(
    system.endsWith(
      "\n\nStructured output contract:\nDescription: One invoice, as printed. Amounts are numbers in the invoice currency." +
        "\n\nReturn only valid JSON matching this JSON Schema. Do not wrap it in Markdown.\n\n" +
        JSON.stringify(invoiceOutput.schema)
    )
  );
  // The provider is also handed the schema as responseFormat; the scripted model ignores it. No tools.
  assert.deepEqual(model.requests[0].responseFormat?.schema, invoiceOutput.schema);
  assert.deepEqual(model.requests[0].tools, []);

  // The repair call carried the original text plus the validation errors.
  assert.equal(userOf(model.requests[0]), INVOICE_TEXT);
  assert.ok(userOf(model.requests[1]).startsWith(`${INVOICE_TEXT}\n\nYour previous reply was rejected: Structured output failed validation:`));

  // The ```json fence was stripped; `json` is the model's object, `value` is what parse returned.
  assert.deepEqual(json, GOOD);
  assert.deepEqual(invoice, { ...GOOD, lineItemsTotal: 52, totalMatches: true });
});

test("with maxRepairs: 0, runJson makes one model call, then throws", async () => {
  const { model, app } = appWith(JSON.stringify({ ...GOOD, currency: "YEN" }), JSON.stringify(GOOD));
  await assert.rejects(extractInvoice(app, INVOICE_TEXT, { maxRepairs: 0 }), (error) => {
    assert.equal(error.message, 'Structured output failed validation: $.currency must be one of ["USD","EUR","GBP"]');
    assert.equal(error.attempts.length, 1);
    return true;
  });
  assert.equal(model.calls, 1, "the second scripted reply was never requested");
});

test("prose instead of JSON is a parse error; a second failure ends the extraction", async () => {
  const { model, app } = appWith("The invoice total is $52.", "Still prose, sorry.");
  await assert.rejects(extractInvoice(app), /^OmegaStructuredOutputError: Structured output expected JSON, but parsing failed: /);
  assert.equal(model.calls, 2);
});

test("numeric, length and item-count bounds are enforced (F-065)", async () => {
  const bad = { ...GOOD, vendor: "", lineItems: [{ description: "Widget", quantity: 0, unitPrice: -1 }], total: -5 };
  const { app } = appWith(JSON.stringify(bad));
  await assert.rejects(app.runJson(INVOICE_TEXT, { maxRepairs: 0 }), (error) => {
    assert.match(error.message, /\$\.vendor must be at least 1 character\(s\)/);
    assert.match(error.message, /\$\.lineItems\[0\]\.quantity must be >= 1/);
    assert.match(error.message, /\$\.lineItems\[0\]\.unitPrice must be >= 0/);
    assert.match(error.message, /\$\.total must be >= 0/);
    return true;
  });

  const { app: emptyApp } = appWith(JSON.stringify({ ...GOOD, lineItems: [] }));
  await assert.rejects(emptyApp.runJson(INVOICE_TEXT, { maxRepairs: 0 }), /\$\.lineItems must have at least 1 item\(s\)/);
});

test("pattern is shown to the model and enforced: a non-ISO date fails validation", async () => {
  const { model, app } = appWith(JSON.stringify({ ...GOOD, issueDate: "12/03/2026" }));
  await assert.rejects(app.runJson(INVOICE_TEXT, { maxRepairs: 0 }), /\$\.issueDate must match the pattern/);
  assert.ok(systemOf(model.requests[0]).includes('"pattern":"^\\\\d{4}-\\\\d{2}-\\\\d{2}$"'));
});

test("parse runs after validation: a total that disagrees with the line items is flagged, not rejected", async () => {
  const { app } = appWith(JSON.stringify({ ...GOOD, total: 55 }));
  const { invoice } = await extractInvoice(app);
  assert.equal(invoice.lineItemsTotal, 52);
  assert.equal(invoice.totalMatches, false);
});

test("a call-level output replaces the agent's contract in the prompt and in validation (F-064)", async () => {
  // The second call's reply breaks the schema, and so does its repair turn's.
  const { model, app } = appWith('{"kind":"invoice","confidence":0.97}', '{"kind":"invoice","confidence":1.5}', '{"kind":"invoice","confidence":1.5}');
  assert.deepEqual(await classifyDocument(app, INVOICE_TEXT), { kind: "invoice", confidence: 0.97 });

  const system = systemOf(model.requests[0]);
  assert.ok(system.endsWith(JSON.stringify(documentKindOutput.schema)));
  assert.equal(system.split("Structured output contract:").length, 2, "exactly one contract block");
  assert.ok(!system.includes('"lineItems"'), "the invoice schema is not shown for this call");

  await assert.rejects(classifyDocument(app, INVOICE_TEXT), /\$\.confidence must be <= 1/);
});

test("runAgent with an output schema is prompt-only: nothing is parsed or validated", async () => {
  const model = scriptedModel({ id: "scripted-invoices", turns: ["not json at all"] });
  const result = await runAgent(
    { name: "Invoice extractor", instructions: "Extract the invoice.", model: model.id, output: invoiceOutput },
    INVOICE_TEXT,
    { providers: [model] }
  );
  assert.equal(result.content, "not json at all");
  assert.ok(systemOf(model.requests[0]).includes("Structured output contract:"));
});

test("node examples/cookbook/07-structured-extraction/index.mjs prints both attempts and the invoice", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8" });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^attempt 1: rejected: Structured output failed validation: \$\.currency must be one of \["USD","EUR","GBP"\]; \$\.lineItems\[0\]\.quantity must be integer, received string$/m);
  assert.match(run.stdout, /^attempt 2: valid$/m);
  const line = run.stdout.split("\n").find((text) => text.startsWith("invoice: "));
  assert.deepEqual(JSON.parse(line.slice("invoice: ".length)), { ...GOOD, lineItemsTotal: 52, totalMatches: true });
});
