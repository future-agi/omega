// MCP bridge intake and activation: what each intake, evidence, receipt, policy and runtime option
// changes. The flow runs against the real notes server process and recorded OpenAI replies.
import assert from "node:assert/strict";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import {
  createMcpToolBridgeActivationPlan,
  createMcpToolBridgeActivationReceipt,
  createMcpToolBridgePlan,
  createMcpToolBridgeRuntimeTools,
  FileMcpToolBridgeActivationReceiptStore,
  InMemoryMcpToolBridgeActivationReceiptStore,
  InMemoryMcpToolBridgeIntakeStore,
  type McpToolBridgeExecutionRequest
} from "@omega/core";
import { withReplay } from "@omega/core/testing";
import { SAVE_NOTE } from "../../replies.ts";
import { main as activate } from "./activate.ts";
import { main as evidence } from "./evidence.ts";
import { main as intake } from "./intake.ts";
import { main as policy } from "./policy.ts";

// A server's tool list without a server: one read-only tool and one that writes.
const TOOLS = [
  { name: "list_notes", inputSchema: { type: "object", properties: {} }, annotations: { readOnlyHint: true } },
  { name: "add_note", inputSchema: { type: "object", properties: { text: { type: "string" } } } }
];

async function activated(options: { trustedServer?: boolean; bridgeTarget?: "server" | "frontend" } = {}) {
  const store = new InMemoryMcpToolBridgeIntakeStore();
  const plan = createMcpToolBridgePlan(TOOLS, { source: "notes", namePrefix: "notes_", ...options });
  const pending = await store.save({ plan });
  const accepted = await store.accept(pending.id, { reviewerId: "ana" });
  const activation = createMcpToolBridgeActivationPlan(accepted, {
    bridgeAdapterId: "notes-adapter",
    trustProviders: [{ providerId: "security-review", status: "verified" }]
  });
  return { store, pending, accepted, activation, receipt: createMcpToolBridgeActivationReceipt(activation) };
}

test("the flow: a pending intake is blocked, the accepted one activates, and its tools run in an agent", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { result: run, requests } = await withReplay({ exchanges: SAVE_NOTE }, activate);
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "pending intake: blocked by intake_accepted, permission_surface_reviewed",
    "accepted intake: ready; receipt activated, 3 tools",
    "answer: Saved: the release is on Friday."
  ]);
  assert.equal(run.pending.status, "pending");
  assert.equal(run.pending.ownerId, "platform-team");
  assert.equal(run.accepted.id, run.pending.id, "a review changes the record in place");
  assert.equal(run.receipt.activatedBy, "ana");
  assert.deepEqual(run.tools.map((tool) => tool.name), ["notes_add_note", "notes_list_notes", "notes_server_env"]);
  // The runtime tools keep the plan's risk: an untrusted server's tools still ask for approval.
  assert.equal(run.tools[0]!.annotations?.risk, "high");
  assert.equal(run.tools[0]!.annotations?.approval?.mode, "on-risk");
  assert.equal(run.tools[0]!.annotations?.metadata?.bridgeAdapterId, "notes-stdio");
  assert.equal(run.tools[0]!.annotations?.metadata?.bridgeActivationReceiptId, run.receipt.id);
  assert.deepEqual(requests[0]!.view.tools, ["notes_add_note", "notes_list_notes", "notes_server_env"]);
  assert.deepEqual(run.result.toolResults.map((call) => [call.name, call.ok]), [["notes_add_note", true]]);
  assert.match(requests[1]!.view.toolResults[0]!.output, /saved note 1/);
});

test("runtime tools are refused for a blocked receipt, a stale pending record, or a retired intake", async () => {
  const { store, pending, accepted, activation, receipt } = await activated();
  const executor = async () => ({ content: [{ type: "text" as const, text: "ran" }] });
  const blocked = createMcpToolBridgeActivationReceipt(createMcpToolBridgeActivationPlan(pending, {}));
  assert.equal(blocked.status, "blocked");
  assert.equal(blocked.toolsActivated, 0);
  assert.throws(() => createMcpToolBridgeRuntimeTools(accepted, blocked, executor), {
    message: `MCP bridge activation receipt must be activated before runtime registration: ${blocked.id}`
  });
  assert.equal(activation.status, "ready");
  assert.throws(() => createMcpToolBridgeRuntimeTools(pending, receipt, executor), {
    message: `MCP bridge intake must be accepted before runtime registration: ${pending.id}`
  });
  const tools = createMcpToolBridgeRuntimeTools(accepted, receipt, executor);
  const retired = await store.retire(accepted.id);
  assert.throws(() => createMcpToolBridgeRuntimeTools(retired, receipt, executor), /must be accepted/);
  // The check runs when the tools are built: a tool built before the retirement still runs.
  assert.deepEqual(await tools[0]!.execute({}, {} as never), { content: [{ type: "text", text: "ran" }], isError: false });
});

test("targets keeps the tools whose bridge target it names; the executor receives the call", async () => {
  const server = await activated();
  const frontend = await activated({ bridgeTarget: "frontend" });
  const calls: McpToolBridgeExecutionRequest[] = [];
  const executor = async (request: McpToolBridgeExecutionRequest) => {
    calls.push(request);
    return { content: [{ type: "text" as const, text: `ran ${request.mcpName}` }] };
  };
  assert.equal(createMcpToolBridgeRuntimeTools(server.accepted, server.receipt, executor).length, 2, "default: every target");
  assert.equal(createMcpToolBridgeRuntimeTools(server.accepted, server.receipt, executor, { targets: ["frontend"] }).length, 0);
  const [list] = createMcpToolBridgeRuntimeTools(frontend.accepted, frontend.receipt, executor, { targets: ["frontend"] });
  await list!.execute({}, {} as never);
  assert.equal(calls[0]!.mcpName, "list_notes");
  assert.equal(calls[0]!.omegaName, "notes_list_notes");
  assert.equal(calls[0]!.bridgeTarget, "frontend");
  assert.equal(calls[0]!.activationMode, "frontend_bridge_registration");
  assert.equal(calls[0]!.bridgeAdapterId, "notes-adapter");
  assert.equal(calls[0]!.receiptId, frontend.receipt.id);
});

test("intake records: versions, duplicates, reviews in place, the JSON file and the filters", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-intake-"));
  try {
    const { first, accepted, second } = await intake(dir);
    assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
      "v1 pending; saved again: v1, same record true; tags notes, mcp-bridge-intake",
      'reviewed: v1 accepted by ana, metadata {"requestedBy":"support","ticketed":true}',
      "changed plan: v2 pending, previous is v1 true",
      "from the file: v2 pending"
    ]);
    assert.equal(first.reviewedAt, undefined, "a pending intake has no review time");
    assert.ok(accepted.reviewedAt);
    assert.equal(accepted.reviewNotes, "Read the server source; add_note writes one file.");
    assert.equal(accepted.ownerId, "platform-team");
    const file = JSON.parse(await readFile(join(dir, "intakes.json"), "utf8"));
    assert.equal(file.version, 1);
    assert.deepEqual(file.intakes.map((record: { version: number }) => record.version).sort(), [1, 2]);
    // The intake's releaseId links the release when the evidence names none.
    const linked = createMcpToolBridgeActivationPlan(accepted, { bridgeAdapterId: "a" }, { requireReleaseLink: true });
    assert.equal(linked.releaseId, "2026.09.2");
    assert.equal(linked.gates.find((gate) => gate.name === "release_linked")?.passed, true);
    assert.equal(second.trustedServer, true);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }

  // Saving the same plan returns the record only while it has the status you save with.
  const store = new InMemoryMcpToolBridgeIntakeStore();
  const plan = createMcpToolBridgePlan(TOOLS, { source: "notes" });
  const v1 = await store.save({ plan });
  await store.accept(v1.id, { reviewerId: "ana" });
  const v2 = await store.save({ plan });
  assert.equal(v2.version, 2);
  assert.equal(v2.status, "pending");
  // Created already accepted: reviewed at creation.
  const imported = await new InMemoryMcpToolBridgeIntakeStore().save({ plan, status: "accepted", reviewerId: "ana" });
  assert.ok(imported.reviewedAt);
  // Back to pending clears the review time; an unknown id throws.
  const reopened = await store.review(v1.id, { status: "pending" });
  assert.equal(reopened.reviewedAt, undefined);
  assert.equal(reopened.reviewerId, "ana", "fields you leave out keep their value");
  await assert.rejects(store.review("nope", { status: "accepted" }), { message: "MCP bridge intake not found: nope" });
  // Filters: a string is a status; reviewRequired, bridgeTarget and limit narrow the list.
  assert.equal((await store.list("pending")).length, 2);
  assert.equal((await store.list({ reviewRequired: false })).length, 0, "an untrusted plan needs review");
  assert.equal((await store.list({ bridgeTarget: "frontend" })).length, 0);
  assert.equal((await store.list({ source: "notes", limit: 1 })).length, 1);
  assert.equal((await store.latest({ status: "pending", source: "elsewhere" })), undefined);
});

test("evidence: every gate passes; the receipt merges options over evidence", async (t) => {
  t.mock.timers.enable({ apis: ["Date"], now: new Date("2026-10-05T12:00:00.000Z") });
  const log = t.mock.method(console, "log", () => {});
  const { intake: record, activation, receipt } = await evidence();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "intake_accepted              required passed",
    "permission_surface_reviewed  required passed",
    "trust_provider_reviewed      required passed",
    "bridge_adapter_bound         required passed",
    "release_linked               optional passed",
    "rollback_ref_recorded        optional passed",
    'receipt activated by ana, metadata {"change":"enable-notes","window":"tuesday"}',
    "last refs: trust.provider.review, trust_provider:package-signature, trust_provider:security-review, " +
      "reviews/notes-server.md, change/enable-notes",
    "stored receipt found: true"
  ]);
  assert.equal(activation.releaseId, "2026.09.2");
  assert.equal(activation.rollbackRef, "notes-bridge@2026.09.1");
  assert.equal(receipt.rollbackRef, "notes-bridge@2026.09.1");
  assert.equal(activation.evidence.trustProviders?.[1]?.trustRoot, "acme-security");
  assert.deepEqual(activation.evidence.trustProviders?.[0]?.findings, ["unsigned package"]);

  // Accepted without a reviewer and with no permissionSurfaceReviewed: the permission gate fails.
  const bare = createMcpToolBridgeActivationPlan(record, { bridgeAdapterId: "a", trustProviderReviewed: true });
  assert.deepEqual(bare.gates.filter((gate) => !gate.passed).map((gate) => gate.name),
    ["permission_surface_reviewed", "release_linked", "rollback_ref_recorded"]);
  // trustProviderReviewed alone passes the trust gate; a failed provider alone does not; a blank id is dropped.
  const trustGate = (plan: ReturnType<typeof createMcpToolBridgeActivationPlan>) =>
    plan.gates.find((gate) => gate.name === "trust_provider_reviewed")!;
  assert.equal(trustGate(bare).passed, true);
  const failedOnly = createMcpToolBridgeActivationPlan(record, { trustProviders: [{ providerId: "sig", status: "failed" }] });
  assert.equal(trustGate(failedOnly).passed, false);
  const blank = createMcpToolBridgeActivationPlan(record, { trustProviders: [{ providerId: " ", status: "verified" }] });
  assert.equal(trustGate(blank).passed, false);
  assert.equal(blank.evidence.trustProviders, undefined);
  // Expired evidence is retained for audit, but cannot pass the trust gate.
  const expired = createMcpToolBridgeActivationPlan(record, {
    trustProviders: [{ providerId: "review", status: "verified", expiresAt: "2020-01-01T00:00:00.000Z" }]
  });
  assert.equal(trustGate(expired).passed, false);
  assert.equal(expired.evidence.trustProviders?.[0]?.expiresAt, "2020-01-01T00:00:00.000Z");
  // Without receipt options, the evidence's activatedBy is used.
  assert.equal(createMcpToolBridgeActivationReceipt(activation).activatedBy, "release-bot");
});

test("policy: each flag makes its gate required or optional", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const plans = await policy();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "defaults: ready",
    "release and rollback required: blocked by release_linked, rollback_ref_recorded",
    "...and both given: ready",
    "trust review required: blocked by trust_provider_reviewed",
    "no adapter required: ready",
    "pending, no acceptance or review required: ready",
    "untrusted, trust review not required: blocked by trust_provider_reviewed"
  ]);
  const required = (index: number) =>
    Object.fromEntries(plans[index]!.gates.map((gate) => [gate.name, gate.required]));
  assert.deepEqual(required(0), {
    intake_accepted: true,
    permission_surface_reviewed: true,
    trust_provider_reviewed: false,
    bridge_adapter_bound: true,
    release_linked: false,
    rollback_ref_recorded: false
  });
  assert.equal(required(1).release_linked, true);
  assert.equal(required(1).rollback_ref_recorded, true);
  assert.equal(required(4).bridge_adapter_bound, false);
  assert.equal(required(5).intake_accepted, false);
  assert.equal(required(5).permission_surface_reviewed, false);
  assert.equal(required(6).trust_provider_reviewed, true, "untrusted: required whatever the policy says");
});

test("receipt stores: filters by intake, source, status and adapter; the file store survives a reopen", async () => {
  const { accepted, pending, receipt } = await activated();
  const blocked = createMcpToolBridgeActivationReceipt(createMcpToolBridgeActivationPlan(pending, {}));
  const dir = await mkdtemp(join(tmpdir(), "omega-mcp-receipts-"));
  try {
    const file = join(dir, "receipts.json");
    const store = new FileMcpToolBridgeActivationReceiptStore(file);
    await store.save(receipt);
    await store.save(blocked);
    const reopened = new FileMcpToolBridgeActivationReceiptStore(file);
    assert.equal((await reopened.list(accepted.id)).length, 2, "a string filter is an intake id");
    assert.deepEqual((await reopened.list({ status: "activated" })).map((r) => r.id), [receipt.id]);
    assert.deepEqual((await reopened.list({ bridgeAdapterId: "notes-adapter" })).map((r) => r.id), [receipt.id]);
    assert.equal((await reopened.list({ source: "notes", limit: 1 })).length, 1);
    assert.equal(await reopened.latest({ source: "elsewhere" }), undefined);
    assert.equal((await reopened.get(receipt.id))?.status, "activated");
    const memory = new InMemoryMcpToolBridgeActivationReceiptStore();
    await memory.save(receipt);
    assert.equal((await memory.latest({ intakeId: accepted.id }))?.id, receipt.id);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
