// Keyless test for cookbook 19. Run: node --test examples/cookbook/19-least-privilege-audit-trail/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { randomBytes } from "node:crypto";
import { copyFileSync, existsSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { test } from "node:test";
import { FileOmegaAuditLogStore, capabilitiesFromAllowedTools, hashAuditEntry } from "@omega/core";
import { tempDir } from "../_shared/fixtures.mjs";
import { PRINCIPAL, createModel, createSupportTools, listDenialsWithCli, runSupportDesk, tamperChecks } from "./index.mjs";

// Keyless by construction, even if the shell exported OMEGA_LIVE_VERTEX=1.
delete process.env.OMEGA_LIVE_VERTEX;

const DENIAL = "capability 'send' on surface 'network' (requirement 'oncall.notify') is not granted to principal 'agent:support-desk'.";
const oldestFirst = async (store) => (await store.list()).reverse();
const summary = (entry) => [entry.authorization.decision, entry.authorization.action, entry.authorization.resource, entry.authorization.resourceId];

test("the grant decides: the read runs, the webhook is denied before it runs, the unprivileged call runs", async () => {
  const model = createModel();
  const { output, outbox, events } = await runSupportDesk({ model, key: randomBytes(32) });

  assert.deepEqual(output.toolResults.map((call) => [call.name, call.ok]), [["read_ticket", true], ["post_webhook", false], ["format_reply", true]]);
  const [read, notify, reply] = output.toolResults;
  assert.equal(read.content.text, "Checkout fails with a 502 for EU customers since 09:10 UTC.");
  assert.equal(notify.error, DENIAL);
  assert.equal(notify.metadata.syscallDenied, true);
  assert.deepEqual(outbox, [], "post_webhook's body never ran");
  assert.deepEqual(reply.content, { reply: "[T-42] We are on it and will update you within the hour." });

  // The model was told why, as a tool result it can act on.
  const shown = model.requests[1].messages.filter((message) => message.role === "tool").map((message) => JSON.parse(message.content));
  assert.deepEqual(shown[1], { error: "syscall denied", reason: DENIAL });
  assert.equal(output.content, `Drafted: "[T-42] We are on it and will update you within the hour." The on-call notification was blocked: ${DENIAL}`);

  // The trace carries one syscall decision per call.
  assert.deepEqual(
    events.filter((event) => event.kind === "tool.syscall.authorized").map((event) => [event.data.name, event.data.decision]),
    [["read_ticket", "allow"], ["post_webhook", "deny"], ["format_reply", "allow"]]
  );
});

test("every decision is in the keyed ledger, in call order, and the chain verifies only with the key", async () => {
  const key = randomBytes(32);
  const { ledgerFile, auditLog } = await runSupportDesk({ model: createModel(), key });

  const entries = await oldestFirst(auditLog);
  assert.deepEqual(entries.map(summary), [
    ["allow", "read", "document", "read_ticket"],
    ["deny", "send", "network", "post_webhook"],
    ["allow", "invoke", "tool", "format_reply"]
  ]);
  assert.ok(entries.every((entry) => entry.alg === "hmac-sha256" && entry.anchored === true));
  assert.ok(entries.every((entry) => entry.authorization.principalId === PRINCIPAL.id));
  assert.equal(entries[0].previousHash, null);
  assert.equal(entries[1].previousHash, entries[0].hash);
  assert.equal(entries[2].previousHash, entries[1].hash);
  assert.equal(entries[1].authorization.metadata.requirementId, "oncall.notify");
  assert.equal(entries[2].authorization.metadata.kind, "unprivileged-invocation");
  assert.ok(existsSync(`${ledgerFile}.anchor`), "a signed height anchor sits beside the ledger");

  assert.deepEqual(await auditLog.verifyChain(), { ok: true, length: 3 });
  assert.equal((await new FileOmegaAuditLogStore(ledgerFile, randomBytes(32)).verifyChain()).ok, false, "a different key does not verify");
  assert.equal((await new FileOmegaAuditLogStore(ledgerFile).verifyChain()).ok, false, "no key cannot verify a keyed chain");
});

test("capabilitiesFromAllowedTools grants what the tools declare: the webhook goes out and the ledger records an allow", async () => {
  const grants = capabilitiesFromAllowedTools(createSupportTools().tools);
  assert.deepEqual(grants, { capabilities: [{ surface: "document", grants: ["read"] }, { surface: "network", grants: ["send"] }] });
  const key = randomBytes(32);
  const { output, outbox, auditLog, ledgerFile } = await runSupportDesk({ model: createModel(), key, grants });
  assert.ok(output.toolResults.every((call) => call.ok));
  assert.deepEqual(outbox, [{ channel: "#oncall", text: "T-42: checkout 502 for EU customers" }]);
  assert.deepEqual((await oldestFirst(auditLog)).map(summary)[1], ["allow", "send", "network", "post_webhook"]);
  // With no deny in the ledger, the tamper check flips the first allow instead, and is still caught.
  assert.deepEqual((await tamperChecks(ledgerFile, key)).editedInPlace.firstBreak.index, 0);
});

test("omega audit logs lists the denial, and lists a tampered keyed ledger with only a note on stderr", async () => {
  const key = randomBytes(32);
  const { ledgerFile } = await runSupportDesk({ model: createModel(), key });

  const cli = listDenialsWithCli(ledgerFile);
  assert.equal(cli.status, 0, cli.stderr);
  assert.equal(cli.entries.length, 1);
  assert.deepEqual(summary(cli.entries[0]), ["deny", "send", "network", "post_webhook"]);

  // Without --json: one line per entry, newest first.
  const cliPath = fileURLToPath(new URL("../../../packages/cli/dist/index.js", import.meta.url));
  const text = spawnSync(process.execPath, [cliPath, "audit", "logs", "list", "--store", ledgerFile], {
    env: { ...process.env, OMEGA_NO_UPDATE_CHECK: "1" },
    encoding: "utf8"
  });
  assert.equal(text.status, 0, text.stderr);
  const lines = text.stdout.trim().split("\n");
  assert.equal(lines.length, 3);
  assert.match(lines.find((line) => line.includes("post_webhook")), /^\S+ {2}DENY {3}agent:support-desk {2}send network:post_webhook {2}\[audit-000000000001-[0-9a-f]{12}\]$/);

  const tampered = join(tempDir("omega-cookbook-19-test-"), "tampered.json");
  copyFileSync(ledgerFile, tampered);
  const ledger = JSON.parse(readFileSync(tampered, "utf8"));
  ledger.entries[1].authorization.decision = "allow";
  writeFileSync(tampered, JSON.stringify(ledger));
  const afterTamper = listDenialsWithCli(tampered);
  assert.equal(afterTamper.status, 0);
  assert.deepEqual(afterTamper.entries, [], "the forged allow is listed as an allow");
  assert.match(afterTamper.stderr, /HMAC-keyed; pass --key-env/, "list cannot verify a keyed ledger without its key, and says so");
});

test("a keyed ledger catches an edit, a re-chained edit (a downgrade), a dropped tail and a deleted anchor", async () => {
  const key = randomBytes(32);
  const { ledgerFile } = await runSupportDesk({ model: createModel(), key });
  const verdicts = await tamperChecks(ledgerFile, key);

  assert.deepEqual(verdicts.untouched, { ok: true, length: 3 });
  assert.equal(verdicts.editedInPlace.ok, false);
  assert.deepEqual([verdicts.editedInPlace.firstBreak.reason, verdicts.editedInPlace.firstBreak.index], ["hash_mismatch", 1]);
  assert.equal(verdicts.editedAndRechained.ok, false);
  assert.equal(verdicts.editedAndRechained.firstBreak.reason, "hash_mismatch");
  assert.match(verdicts.editedAndRechained.firstBreak.message, /is unkeyed in a keyed chain \(downgrade attempt\)/);
  assert.equal(verdicts.newestEntryDropped.ok, false);
  assert.equal(verdicts.newestEntryDropped.firstBreak.reason, "length_anchor_mismatch");
  assert.match(verdicts.newestEntryDropped.firstBreak.message, /holds 2 entries but the signed anchor commits to 3/);

  // Deleting the anchor does not help: anchored entries make it mandatory.
  rmSync(`${ledgerFile}.anchor`);
  const withoutAnchor = await new FileOmegaAuditLogStore(ledgerFile, key).verifyChain();
  assert.equal(withoutAnchor.ok, false);
  assert.equal(withoutAnchor.firstBreak.reason, "length_anchor_mismatch");
  assert.match(withoutAnchor.firstBreak.message, /signed length anchor is missing from disk/);
});

test("an unkeyed ledger catches an in-place edit, but an insider who re-chains it passes verification", async () => {
  const { ledgerFile, auditLog } = await runSupportDesk({ model: createModel() }); // no key
  const entries = await oldestFirst(auditLog);
  assert.ok(entries.every((entry) => entry.alg === "sha256"));
  assert.equal(existsSync(`${ledgerFile}.anchor`), false, "no key, no anchor");
  assert.deepEqual(await auditLog.verifyChain(), { ok: true, length: 3 });

  const ledger = JSON.parse(readFileSync(ledgerFile, "utf8"));
  ledger.entries[1].authorization.decision = "allow";
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  assert.equal((await auditLog.verifyChain()).firstBreak.reason, "hash_mismatch", "verifyChain re-reads the file");

  let previousHash = null;
  for (const entry of ledger.entries) {
    delete entry.hash;
    entry.previousHash = previousHash;
    entry.hash = hashAuditEntry(entry);
    previousHash = entry.hash;
  }
  writeFileSync(ledgerFile, JSON.stringify(ledger));
  assert.deepEqual(await auditLog.verifyChain(), { ok: true, length: 3 }, "the forged allow verifies");
});

test("node examples/cookbook/19-least-privilege-audit-trail/index.mjs prints the decisions, the ledger and the tamper verdicts", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const child = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 60_000 });
  assert.equal(child.status, 0, child.stderr);
  assert.match(child.stdout, /^tool post_webhook ok=false -> capability 'send' on surface 'network'/m);
  assert.match(child.stdout, /^webhooks actually sent: 0$/m);
  assert.match(child.stdout, /^ledger deny  send network:post_webhook \(hmac-sha256\)$/m);
  assert.match(child.stdout, /^verifyChain: \{"ok":true,"length":3\}$/m);
  assert.match(child.stdout, /^omega audit logs list --decision deny -> exit 0, 1 entry: post_webhook$/m);
  assert.match(child.stdout, /^tamper editedInPlace: hash_mismatch at entry 1$/m);
  assert.match(child.stdout, /^tamper editedAndRechained: hash_mismatch at entry 0$/m);
  assert.match(child.stdout, /^tamper newestEntryDropped: length_anchor_mismatch at entry 2$/m);
});
