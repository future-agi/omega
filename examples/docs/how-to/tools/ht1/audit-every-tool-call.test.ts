// How-to "Audit every tool call": the granted call runs, the undeclared-but-needed capability is
// refused before the body runs, the tool that declares nothing is still recorded, the chain verifies
// with the key, and the CLI lists the refusal. Also: calls refused before the table leave no entry,
// and without recordUnprivileged the tool that declares nothing leaves none either.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, existsSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  FileOmegaAuditLogStore,
  InMemoryOmegaAuditLogStore,
  capabilitySet,
  createSyscallTable,
  runAgent,
  syscallForToolCall,
  type OmegaAuditLogStore
} from "@omega/core";
import { MODELS } from "../../../_shared/models.ts";
import { replyExchange, withReplay } from "@omega/core/testing";
import { CHECK_KEY, main as check } from "./audit-every-tool-call-check.ts";
import { draftReply, leastPrivilege, main as task, openLedger, postWebhook } from "./audit-every-tool-call.ts";
import { omega } from "./omega-cli.ts";

const principal = { id: "agent:support-desk", roles: [] };

test("check that it works: allow, deny and a recorded plain call, a verified chain, and the CLI's refusals", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const posted = t.mock.method(postWebhook, "execute");
  const { result, requests, listed } = await check();

  assert.deepEqual(log.mock.calls.map((c) => c.arguments[0]), [
    "allow read document:read_ticket",
    "deny send network:post_webhook",
    "allow invoke tool:draft_reply",
    'chain: {"ok":true,"length":3}',
    "$ omega audit logs list --decision deny",
    "<time>  DENY   agent:support-desk  send network:post_webhook  [<entry-id>]"
  ]);
  assert.equal(listed.status, 0);
  assert.equal(posted.mock.callCount(), 0, "post_webhook never ran");
  assert.deepEqual(result.toolResults.map((c) => c.ok), [true, false, true]);
  assert.equal(result.toolResults[1]!.metadata?.syscallDenied, true);
  assert.deepEqual(JSON.parse(requests[1]!.view.toolResults[1]!.output), {
    error: "syscall denied",
    reason:
      "capability 'send' on surface 'network' (requirement 'oncall.notify') is not granted to principal 'agent:support-desk'."
  });
});

test("step 2: the ledger is keyed, anchored beside the file, and refuses to open without a key", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-audit-test-"));
  const file = join(dir, "audit-log.json");
  const previous = process.env.AUDIT_LOG_KEY;
  try {
    delete process.env.AUDIT_LOG_KEY;
    assert.throws(() => openLedger(file), /Set AUDIT_LOG_KEY/);
    process.env.AUDIT_LOG_KEY = CHECK_KEY;
    const { fixture } = await import("./audit-every-tool-call-check.ts");
    await withReplay(fixture, () => task(file));
    const entries = JSON.parse(readFileSync(file, "utf8")).entries as { alg: string }[];
    assert.ok(entries.every((entry) => entry.alg !== "sha256"), "entries are signed with the key, not plain sha256");
    assert.ok(existsSync(`${file}.anchor`), "a signed height anchor is written beside the file");
    const unkeyed = await new FileOmegaAuditLogStore(file).verifyChain();
    assert.equal(unkeyed.ok, false, "verifying without the key fails");
    assert.equal(unkeyed.ok ? "" : unkeyed.firstBreak.reason, "hash_mismatch");
    const home = join(dir, "home");
    const all = omega(["audit", "logs", "list", "--store", file, "--json"], dir, home);
    const listed = JSON.parse(all.stdout) as { entryId: string; authorization: { decision: string } }[];
    assert.equal(listed.length, 3);
    const denied = listed.find((entry) => entry.authorization.decision === "deny")!;
    const one = omega(["audit", "logs", "get", denied.entryId, "--store", file, "--json"], dir, home);
    assert.equal(one.status, 0, "get --json prints one entry in full");
    const entry = JSON.parse(one.stdout) as {
      hash: string;
      previousHash: string;
      authorization: { resourceId: string; reasons: string[] };
    };
    assert.equal(entry.authorization.resourceId, "post_webhook");
    assert.equal(typeof entry.hash, "string");
    assert.equal(typeof entry.previousHash, "string", "the deny links to the entry before it");
    assert.ok(entry.authorization.reasons.length > 0, "the entry says why it was denied");
    const missing = omega(["audit", "logs", "list", "--store", join(dir, "nope.json")], dir, home);
    assert.equal(missing.status, 2);
    assert.equal(missing.stdout.trim(), `error: audit log store ${join(dir, "nope.json")} not found`);
  } finally {
    if (previous === undefined) delete process.env.AUDIT_LOG_KEY;
    else process.env.AUDIT_LOG_KEY = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});

test("step 3: recordUnprivileged records a tool that declares nothing; without it, nothing is recorded", async () => {
  const withIt = new InMemoryOmegaAuditLogStore();
  const call = syscallForToolCall({ principal, toolName: "draft_reply", callId: "c1", annotations: draftReply.annotations ?? {} });
  assert.equal((await leastPrivilege(withIt).authorize(call)).decision, "allow");
  assert.equal((await withIt.list()).length, 1);

  const without = new InMemoryOmegaAuditLogStore();
  const lean = createSyscallTable({
    policy: { roles: [] },
    auditLog: without,
    grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }])
  });
  assert.equal((await lean.authorize(call)).decision, "allow");
  assert.equal((await without.list()).length, 0);
});

test("a ledger that cannot be written rejects the run, and the tool does not run", async (t) => {
  const ran = t.mock.method(postWebhook, "execute");
  const full: OmegaAuditLogStore = {
    record: async () => {
      throw new Error("ENOSPC: no space left on device");
    },
    get: async () => undefined,
    list: async () => []
  };
  const oneCall = {
    exchanges: [
      replyExchange(MODELS.openai, {
        id: "01",
        toolCalls: [{ id: "call_1", name: "post_webhook", arguments: { text: "T-42" } }]
      })
    ]
  };
  await assert.rejects(
    withReplay(oneCall, () =>
      runAgent(
        { name: "Support desk", instructions: "Tell on-call.", model: "openai:gpt-4o-mini", tools: [postWebhook] },
        "Ticket T-42 just came in.",
        { syscallTable: leastPrivilege(full), syscallPrincipal: principal }
      )
    ),
    /ENOSPC/
  );
  assert.equal(ran.mock.callCount(), 0);
});

test("a call refused before the table, here for bad arguments, leaves no ledger entry", async (t) => {
  t.mock.method(console, "log", () => {});
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-ht1-audit-test-"));
  const file = join(dir, "audit-log.json");
  const previous = process.env.AUDIT_LOG_KEY;
  process.env.AUDIT_LOG_KEY = CHECK_KEY;
  try {
    const bad = {
      exchanges: [
        replyExchange(MODELS.openai, { id: "01", toolCalls: [{ id: "call_1", name: "post_webhook", arguments: { text: 5 } }] }),
        replyExchange(MODELS.openai, { id: "02", text: "Could not post." }, { toolResultIncludes: ["Invalid input"] })
      ]
    };
    await withReplay(bad, () => task(file));
    assert.equal(existsSync(file), false, "no entry was ever written");
  } finally {
    if (previous === undefined) delete process.env.AUDIT_LOG_KEY;
    else process.env.AUDIT_LOG_KEY = previous;
    rmSync(dir, { recursive: true, force: true });
  }
});
