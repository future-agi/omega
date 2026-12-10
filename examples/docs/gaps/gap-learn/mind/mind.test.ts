// Persistent mind: one directory keeps memory, learning and capabilities across handles and
// across processes; the ranking backends persist, gate and roll back as the page says.
import assert from "node:assert/strict";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { SqliteBrainMemoryBackend, createFileCapabilityPlane, createLocalUnifiedMind } from "@omega/core";
import { layered } from "./brain.ts";
import { main as mindProcess } from "./mind-process.ts";
import { main as output } from "./output.ts";
import { main as twoProcesses } from "./two-processes-output.ts";
import { main as teachOrRecall } from "./two-processes.ts";
import { main as smallest } from "./smallest.ts";
import { main as brain } from "./brain.ts";
import { main as capabilities } from "./capabilities.ts";
import { main as stores } from "./stores.ts";

function captured(t: { mock: { method: (o: object, m: string, f: (...a: unknown[]) => void) => unknown } }) {
  const lines: string[] = [];
  t.mock.method(console, "log", (...args: unknown[]) => lines.push(args.join(" ")));
  return lines;
}

test("smallest: a second handle on the directory sees memory, learning and capabilities", async (t) => {
  const lines = captured(t);
  await output("smallest");
  assert.deepEqual(lines, [
    "memory: Refunds over 500 dollars need a manager's approval.",
    "written by: support-bot, through unified-mind",
    "lesson: State the 500 dollar approval limit up front. (candidate)",
    "capability: refund limit check"
  ]);
});

test("two processes: the lesson from process 1 is in process 2's first request", async (t) => {
  const lines = captured(t);
  const { dir, teach, recall } = await twoProcesses(true);
  try {
    assert.deepEqual(lines, [
      "teach: tools search_kb (failed), lookup_order",
      "teach: 2 lessons promoted, 2 memory records on disk",
      "teach: answer \"Order A-1042 has shipped.\"",
      "recall: tools lookup_order",
      "recall: remembered \"Tool search_kb failed with error: knowledge base timed out on order status questions.\"",
      "recall: capability \"order status without the knowledge base\" (fitness 0.9)",
      "recall: answer \"Order A-2001 has shipped.\""
    ]);
    assert.notEqual(teach.pid, recall.pid, "two separate processes");
    const [firstRecallRequest] = recall.json.views as { system: string; toolResults: unknown[] }[];
    assert.match(firstRecallRequest!.system, /Relevant memory: facts you already know about this user and their organization, each tagged with its source record\. Answer from them, and do not say you have no information when one of them answers the question\. If records conflict, the one with the newest written= date is current:[\s\S]*knowledge base timed out on order status questions/);
    const [firstTeachRequest] = teach.json.views as { system: string }[];
    assert.doesNotMatch(firstTeachRequest!.system, /Relevant memory/);
    const onDisk = JSON.parse(readFileSync(join(dir, "memory.json"), "utf8")) as { records: { metadata?: { provenance?: { source: string } } }[] };
    assert.ok(onDisk.records.every((r) => r.metadata?.provenance?.source === "unified-mind"));
    const learning = await createLocalUnifiedMind(dir).learning.list("support-bot");
    assert.equal(learning.length, 3, "two lessons from process 1, one from process 2");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("brain backends: durable reopen, society fence, private shared by the instance, reversible sleep", async (t) => {
  const lines = captured(t);
  await output("brain");
  assert.deepEqual(lines, [
    "after reopen: 2 memories, 5 recorded uses",
    "top hit: Refunds over 500 dollars need a manager. (terms: baseLevel, spreading, partialMatch, importance, strength)",
    "promote account note: false (names an account number)",
    "promote reset tip: true",
    "support-bot reads: private \"Account 4417\", private \"Reset links\", society \"Reset links\"",
    "billing-bot reads: private \"Account 4417\", private \"Reset links\"",
    "after rollback: private \"Account 4417\", private \"Reset links\"",
    "recall reinforced 1; consolidation wrote 1 summary, retired 3 episodes",
    "tiers now: {\"working\":0,\"episodic\":0,\"semantic\":1}",
    "after rollback: {\"working\":0,\"episodic\":3,\"semantic\":0}"
  ]);
  // The private layer is private to the instance: another agent id in another society reads it.
  const { other } = await layered();
  assert.ok(other.some((hit) => hit.sourceScope === "private" && hit.content.startsWith("Account 4417")));
  assert.ok(other.every((hit) => hit.sourceScope !== "society"), "the society layer is fenced");
});

test("SqliteBrainMemoryBackend keeps memories in the file; the in-process mind has no such store", async () => {
  const dir = mkdtempSync(join(tmpdir(), "sqlite-brain-"));
  try {
    const file = join(dir, "b.sqlite");
    const one = await SqliteBrainMemoryBackend.open(file);
    await one.store({ content: "kept", tags: ["x"] });
    one.close();
    const two = await SqliteBrainMemoryBackend.open(file);
    assert.deepEqual((await two.allRecords()).map((r) => r.content), ["kept"]);
    assert.equal(await two.forget((record) => record.content === "kept"), true);
    assert.equal((await two.stats()).count, 0);
    two.close();
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the file capability plane keeps the fitter version and refuses a bad file without touching it", async () => {
  const dir = mkdtempSync(join(tmpdir(), "caps-"));
  try {
    const file = join(dir, "capabilities.json");
    const plane = createFileCapabilityPlane(file);
    await plane.publish({ id: "c", goalId: "g", name: "v1", payload: "", fitness: 0.5 });
    await plane.publish({ id: "c", goalId: "g", name: "v2", payload: "", fitness: 0.9 });
    await plane.publish({ id: "c", goalId: "g", name: "v3", payload: "", fitness: 0.1 });
    assert.deepEqual(plane.all().map((c) => c.name), ["v2"]);
    writeFileSync(file, "not json");
    await assert.rejects(async () => plane.recall(5), /unreadable/);
    await assert.rejects(async () => plane.publish({ id: "d", goalId: "g", name: "x", payload: "", fitness: 0.5 }), /unreadable/);
    assert.equal(readFileSync(file, "utf8"), "not json", "the bad file is left as it was");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("the examples run directly too", async (t) => {
  captured(t);
  const dir = mkdtempSync(join(tmpdir(), "direct-"));
  try {
    await smallest(join(dir, "a"));
    await brain(join(dir, "b"));
    await mindProcess("teach", join(dir, "c"));
    assert.equal(typeof teachOrRecall, "function");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("two handles that both loaded the learning file: every item survives", async () => {
  const dir = mkdtempSync(join(tmpdir(), "mind-race-"));
  try {
    const one = createLocalUnifiedMind(dir);
    const two = createLocalUnifiedMind(dir);
    await one.learning.list();
    await two.learning.list();
    const item = (content: string) => ({
      agentId: "a", status: "candidate" as const, scope: "agent" as const, content, confidence: 0.7,
      evidenceCount: 1, tags: []
    });
    await one.learning.capture(item("from one"));
    await two.learning.capture(item("from two"));
    const kept = await createLocalUnifiedMind(dir).learning.list("a");
    assert.deepEqual(kept.map((i) => i.content).sort(), ["from one", "from two"]);
    // Memory merges writes from other handles under a lock.
    await one.memory.put({ kind: "episodic", scope: "agent", agentId: "a", content: "m1", tags: [], importance: 0.5 });
    await two.memory.put({ kind: "episodic", scope: "agent", agentId: "a", content: "m2", tags: [], importance: 0.5 });
    const memories = await createLocalUnifiedMind(dir).memory.list("agent");
    assert.deepEqual(memories.map((r) => r.content).sort(), ["m1", "m2"]);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("layered memory refuses writes to a closed layer; a lifecycle rollback needs a held snapshot", async () => {
  const { createLayeredMemory, MemoryLifecycle } = await import("@omega/core");
  const memory = createLayeredMemory({ scopes: { private: { read: true, write: true }, shared: { read: true, write: false } } });
  await assert.rejects(memory.write({ content: "x" }, { agentId: "a" }, "shared"), /not permitted to write scope "shared"/);
  const promoted = await memory.promote("missing", "private", "private", { agentId: "a" });
  assert.equal(promoted.promoted, false);
  const life = new MemoryLifecycle();
  assert.equal(await life.rollback("no-such-snapshot"), false);
  const advisory = await life.consolidate();
  assert.equal(advisory.enacted, false, "consolidation only proposes unless enact is true");
});

test("stores: the same four calls on the mind's store and another; the ranking backend ranks by use", async (t) => {
  const lines = captured(t);
  await output("stores");
  assert.deepEqual(lines, [
    "mind (file)  search: Refunds over 500 dollars need a manager's approval.",
    "in memory    search: Refunds over 500 dollars need a manager's approval.",
    "brain        retrieve: Refunds over 500 dollars need a manager's approval. " +
      "(baseLevel, spreading, partialMatch, importance, strength)"
  ]);
});

test("capabilities: one version per id, the fittest; recalled fittest first by another handle", async (t) => {
  const lines = captured(t);
  const all = (await output("capabilities")) as unknown[];
  assert.deepEqual(lines, [
    "refund limit check v2 (billing, fitness 0.9)",
    "order lookup fallback (support, fitness 0.7)"
  ]);
  assert.equal(all.length, 2);
});

test("the stores and capabilities examples run directly on a directory", async (t) => {
  captured(t);
  const dir = mkdtempSync(join(tmpdir(), "mind-direct-"));
  try {
    await stores(dir);
    const all = await capabilities(dir);
    assert.deepEqual(all.map((c) => c.id).sort(), ["order-lookup", "refund-limit"]);
    assert.equal(all.find((c) => c.id === "refund-limit")?.fitness, 0.9);
    const onDisk = JSON.parse(readFileSync(join(dir, "memory.json"), "utf8")) as { records: unknown[] };
    assert.equal(onDisk.records.length, 1, "the mind's store wrote its record to memory.json");
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
