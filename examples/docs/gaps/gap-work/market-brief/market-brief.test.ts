// The market brief, keyless: a scripted model plays the analyst, the source pages are recorded;
// the definition parser, the wide-research fan-out, the artifact store, the citation binder, the
// deliverable engines and the offline share verifier are the real runtime.
import assert from "node:assert/strict";
import { test } from "node:test";
import { verifyArtifactShareReceipt } from "@omega/core";
import { lastUserText, withRoutedReplay } from "@omega/core/testing";
import { main as output } from "./market-brief-output.ts";
import { COMPANIES, main } from "./market-brief.ts";
import { MODEL, capture, responder } from "./replies.ts";

export const EXPECTED = [
  "agent: market-analyst, tools wide_research + cite_source, risky actions require_approval, budget $2",
  "research: 5 companies, 4 answered, failed: Delta",
  "capture failed: https://ember.example/ir answered 404",
  "citations: 3 bound, refused: Ember (dangling_citation)",
  "sheet: sha256-83dc0109bd84… 4 rows as CSV",
  'doc:   sha256-193e6e6d8ca5… "Market brief: 2025 revenue"',
  "share: ok=true",
  "edited copy: ok=false, content_address_mismatch, verification_claim_mismatch"
];

test("research, bind, write and share: only claims with a captured source reach the brief", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result, requests } = await withRoutedReplay(MODEL, responder(), () => main(capture));
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);

  // The definition compiled to a managed spec: the file body is the spec's instructions.
  assert.equal(result.spec.memoryScope.scope, "workspace");
  assert.match(result.spec.instructions ?? "", /^You are a careful market analyst/);

  // One model call per company, each carrying the file's duty and the company, and no tools.
  assert.equal(requests.length, COMPANIES.length);
  const asked = requests.map((r) => /Item: (\w+)$/.exec(lastUserText(r.view))?.[1]).sort();
  assert.deepEqual(asked, [...COMPANIES].sort());
  for (const request of requests) {
    assert.match(lastUserText(request.view), /^You are a careful market analyst/);
    assert.deepEqual(request.view.tools, []);
    assert.equal(request.view.system, "", "the worker sends no system message");
  }
  assert.deepEqual(result.sweep.results.map((r) => [r.item, r.ok]), COMPANIES.map((c) => [c, c !== "Delta"]));

  // Ember answered, but its page was never captured, so its claim is refused, not trusted.
  assert.equal(result.binding.ok, false);
  assert.deepEqual(result.binding.refusals.map((r) => [r.claimId, r.code]), [["Ember", "dangling_citation"]]);

  // The sheet holds the three bound companies and a total the formula computes.
  const tab = (result.sheet.spec as { sheets: { rows: unknown[][] }[] }).sheets[0]!;
  assert.deepEqual(tab.rows.map((row) => row[0]), ["Acme", "Bolt", "Cobalt", "Total"]);
  assert.match(result.sheet.html ?? "", /Cobalt/);

  // The doc names what it left out and why.
  assert.match(JSON.stringify(result.doc.spec), /Delta; Ember \(dangling_citation\)/);

  // The untouched receipt verifies with the secret-free check; the edited copy does not.
  assert.equal(verifyArtifactShareReceipt(result.receipt).ok, true);
  assert.equal(result.check.contentAddressVerified, false);
  assert.equal(result.check.attestationVerified, true, "the attestation itself was not edited");
});

test("the output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), EXPECTED);
});
