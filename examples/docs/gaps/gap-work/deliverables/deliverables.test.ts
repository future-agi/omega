// The deliverables examples, keyless. The engines, the content-addressed store, the index and the
// share verifier are the real runtime; where a model writes the spec, a recorded reply plays it.
import assert from "node:assert/strict";
import { test } from "node:test";
import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_ARTIFACT_ATTESTATION_GENESIS,
  buildArtifactShareAttestation,
  buildArtifactShareReceipt,
  computeDeliverableId,
  createArtifactFs,
  createDeliverableRegistry,
  createDeliverableStore,
  createPassthroughGenerator,
  createProviderFromModel,
  isDeliverableError,
  verifyArtifactShareReceipt
} from "@omega/core";
import { withRoutedReplay } from "@omega/core/testing";
import { main as engineOutput } from "./engine-output.ts";
import { main as engine } from "./engine.ts";
import { OPTION_EXAMPLES, main as optionOutput } from "./options-output.ts";
import { main as options } from "./options.ts";
import { DOC_REPLY, MODEL, responder } from "./replies.ts";
import { main as share } from "./share.ts";
import { main as smallest } from "./smallest.ts";
import { main as versions } from "./versions.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

test("smallest: a passthrough engine makes a content-addressed doc with no model call", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests, result } = await withRoutedReplay(MODEL, () => {
    throw new Error("the passthrough engine must not call a model");
  }, () => smallest());
  assert.equal(requests.length, 0);
  assert.match(result.created.id, /^sha256-[0-9a-f]{64}$/);
  assert.deepEqual(printed(log).slice(1), [
    "title:  Weekly status for the platform team",
    "html:   1698 bytes, no external files",
    "id is the content hash: true",
    'read back: "Weekly status for the platform team", exported as weekly-status-for-the-platform-team.html'
  ]);
  assert.doesNotMatch(result.created.html ?? "", /<script src=|<link [^>]*href=/, "no external files");
});

export const ENGINE_EXPECTED = [
  "title:  From cron to durable runs",
  "blocks: heading, paragraph, heading, list, callout",
  "model:  openai:gpt-4o-mini",
  "export: from-cron-to-durable-runs.md, text/markdown; charset=utf-8",
  "# From cron to durable runs"
];

test("engine: the doc engine makes one model call with its JSON contract, then renders", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { requests, result } = await withRoutedReplay(MODEL, responder(), () => engine(MODEL));
  assert.deepEqual(printed(log), ENGINE_EXPECTED);
  assert.equal(requests.length, 1);
  assert.deepEqual(requests[0]!.view.tools, [], "the engine offers the model no tools");
  assert.match(requests[0]!.view.messages.at(-1)!.text, /moving our job queue from cron to durable runs/);
  assert.match(requests[0]!.view.messages.at(-1)!.text, /brief/i);
  assert.match(requests[0]!.view.messages.at(-1)!.text, /platform team/, "engine options reach the prompt");
  assert.match(requests[0]!.view.system, /^You are Omega's document architect/);
  assert.equal((result.spec as { title: string }).title, DOC_REPLY.title);
});

test("engine: a failed model call is a generation_failed error, and nothing is stored", async () => {
  const failing = () => ({ status: 400, message: "bad request" });
  await assert.rejects(withRoutedReplay(MODEL, failing, () => engine(MODEL)), (error: unknown) => {
    assert.ok(isDeliverableError(error));
    assert.equal(error.code, "generation_failed");
    return true;
  });
});

test("the engine output script prints the same lines", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await engineOutput();
  assert.deepEqual(printed(log), ENGINE_EXPECTED);
});

test("share: the receipt verifies offline, the signature needs the secret, edits are caught", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await share();
  assert.deepEqual(printed(log), [
    "chain: second share links to the first",
    "offline check:        ok=true",
    "with the secret:      ok=true, signature true",
    "with the wrong key:   signature_mismatch",
    "edited share date:    attestation_hash_mismatch,lifetime_mismatch"
  ]);
  assert.equal(result.first.sequence, 0);
  assert.equal(result.offline.signatureVerified, undefined, "no secret, no signature verdict");
});

test("versions: an edited spec is a new version with the same root, and compare names the cell", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const result = await versions();
  assert.deepEqual(printed(log), [
    "versions: 2, root is v1",
    "replace /sheets/0/rows/0/1: 4000 -> 3500",
    "Total,4700"
  ]);
  assert.notEqual(result.v1.id, result.v2.id);
  assert.equal(result.history.currentId, result.v2.id);
});

test("options: register, fallback, a file index across a restart, and request errors", async (t) => {
  t.mock.method(console, "log", () => {});
  assert.deepEqual(await options(), [
    "register twice: duplicate_kind",
    "with replace: true",
    "no fallback: unknown_kind",
    "fallback: deck ok",
    'after restart: 1 listed, "Runbook for the payments outage"',
    "bad id: invalid_request",
    "unknown id: not_found",
    "empty prompt: invalid_request",
    "spec the engine cannot render: generation_failed",
    "made: doc",
    "edited on disk: integrity_failed",
    "task-7: Standup notes",
    'decks: Hiring plan, prompt recorded as "(edited)"',
    "versions: 2 of 3, truncated=true",
    "compare: 1 change shown, truncated=true (max_changes)",
    "limit 51: invalid_request",
    "owner: team-a; team-a sees 1, team-b sees 0"
  ]);
});

test("options output: each named example prints the lines the page shows, in the page's order", async (t) => {
  t.mock.method(console, "log", () => {});
  const all: string[] = [];
  for (const name of ["register", "fallback", "index", "request-errors", "edited-on-disk",
    "create-request", "bounds", "owners"]) {
    all.push(...(await optionOutput(name)));
  }
  assert.deepEqual(all, await options());
  assert.equal(Object.keys(OPTION_EXAMPLES).length, 8);
  await assert.rejects(optionOutput("nope"), /name one example/);
});

test("a spec the engine cannot render is refused before anything is stored: no spec, no index row", async () => {
  const store = createDeliverableStore({
    artifactFs: createArtifactFs({ root: mkdtempSync(join(tmpdir(), "orphan-")) }),
    registry: createDeliverableRegistry(),
    gemini: createProviderFromModel(MODEL),
    fallback: createPassthroughGenerator()
  });
  const spec = { rows: [] };
  const codeOf = (error: unknown) => (isDeliverableError(error) ? error.code : String(error));
  const created = await store.create({ kind: "doc", spec }).catch(codeOf);
  const id = computeDeliverableId("doc", spec);
  assert.equal(created, "generation_failed");
  assert.equal(await store.has(id), false, "nothing was stored: render runs before the spec is put");
  assert.equal((await store.list()).length, 0, "no index row");
  assert.equal(await store.get(id).catch(codeOf), "not_found");
});

test("the offline share check is self-consistency only: a rebuilt receipt passes without the secret", () => {
  const secret = "the-sharer-secret";
  const receiptFor = (spec: unknown, sign: boolean, expiresAt: string) => {
    const artifact = { id: computeDeliverableId("doc", spec), kind: "doc" as const, title: "Brief", spec };
    const attestation = buildArtifactShareAttestation({
      shareId: "share-1", artifactId: artifact.id, kind: "doc", title: "Brief",
      sharedAt: "2026-09-27T00:00:00.000Z", expiresAt, sequence: 0,
      previousHash: OMEGA_ARTIFACT_ATTESTATION_GENESIS, ...(sign ? { secret } : {})
    });
    return JSON.parse(JSON.stringify(buildArtifactShareReceipt({
      artifact, attestation, sharedAt: attestation.sharedAt, expiresAt
    })));
  };
  const future = "2027-01-01T00:00:00.000Z";
  const forged = receiptFor({ version: "omega-doc-spec/v1", title: "Forged", blocks: [] }, false, future);
  assert.equal(verifyArtifactShareReceipt(forged).ok, true, "rebuilt id and attestation pass offline");
  const withSecret = verifyArtifactShareReceipt(forged, { secret });
  assert.deepEqual(withSecret.violations.map((v) => v.code), ["signature_mismatch"]);
  const expired = receiptFor({ version: "omega-doc-spec/v1", title: "Old", blocks: [] }, true, "2000-01-01T00:00:00.000Z");
  assert.equal(verifyArtifactShareReceipt(expired, { secret }).ok, true, "expiresAt is never read");
});
