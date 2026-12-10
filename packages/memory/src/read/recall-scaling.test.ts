/**
 * Recall must stop doing work proportional to the whole corpus — without changing a single thing it
 * returns.
 *
 * Before this, one recall embedded EVERY candidate, every time: a user with 500 memories paid ~500
 * model round-trips before the first token of their next answer, then paid them again on the next
 * recall, and again in the next process. The benchmark assertions below are exact embed COUNTS
 * (deterministic, not timing-based), plus a corpus-growth control: hold the readable scope fixed,
 * multiply the corpus, and the work must not move.
 *
 * The compatibility half matters just as much: an `unverified` memory is still eligible, a legacy
 * event with no cached vector is still recalled, and every packed result is byte-identical to the
 * uncached path.
 */

import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { describe, expect, it } from "vitest";

import { createMemoryScopeRef, type OmegaMemoryScopeRef } from "../contracts.js";
import type { MemoryEmbedder } from "../embedding.js";
import { createMemoryEventLog, type MemoryEventLog } from "../event-log/event-log.js";
import { createMemoryVectorJsonlStore, memoryVectorCacheKey, type MemoryVectorStore } from "../event-log/vector-store.js";
import { packContextWithRecall } from "./recall.js";
import { selectPackCandidates, selectPackCandidatesFrom } from "./select.js";

// --- fixtures --------------------------------------------------------------

const NOW = "2026-07-02T00:00:00.000Z";
const QUERY = "why does my kubernetes pod crash";
const VOCAB = ["kubernetes", "pod", "crash", "banana", "bread", "recipe", "sugar", "deploy"] as const;

function scope(id: string): OmegaMemoryScopeRef {
  return createMemoryScopeRef({ id, scope: "agent", orgId: "acme", agentId: id });
}

function producer() {
  return { id: "worker-1", source: "learning" as const };
}

/** A deterministic keyword embedder that COUNTS its calls — the unit the benchmark is measured in. */
interface CountingEmbedder extends MemoryEmbedder {
  calls: number;
}

/** `null` builds an ANONYMOUS embedder (no `id`) — the case the durable cache must refuse. */
function countingEmbedder(id: string | null = "keyword-test"): CountingEmbedder {
  const embedder: CountingEmbedder = {
    ...(id !== null ? { id } : {}),
    calls: 0,
    embed(text: string): number[] {
      embedder.calls += 1;
      const lower = text.toLowerCase();
      return VOCAB.map((word) => (lower.includes(word) ? 1 : 0));
    }
  };
  return embedder;
}

/** `perScope` distinct claims in each of `scopeCount` scopes, interleaved across the log. */
function corpus(log: MemoryEventLog, scopeCount: number, perScope: number): void {
  for (let round = 0; round < perScope; round += 1) {
    for (let index = 0; index < scopeCount; index += 1) {
      log.append({
        kind: "claim",
        scope: scope(`scope-${index}`),
        producer: producer(),
        recordedAt: new Date(Date.parse(NOW) - (round + 1) * 60_000).toISOString(),
        content: { text: `kubernetes pod crash runbook ${index}/${round}` }
      });
    }
  }
}

function tempFile(): string {
  return join(mkdtempSync(join(tmpdir(), "omega-recall-")), "vectors.jsonl");
}

interface RecallInput {
  readonly log: MemoryEventLog;
  readonly embedder: MemoryEmbedder;
  readonly scopeId: string;
  readonly vectorCache?: MemoryVectorStore;
}

async function recall(input: RecallInput) {
  const candidates = selectPackCandidatesFrom(input.log, new Set([input.scopeId]));
  return packContextWithRecall(candidates, {
    tokenBudget: 1_000_000,
    now: NOW,
    log: input.log,
    embedder: input.embedder,
    query: QUERY,
    ...(input.vectorCache !== undefined ? { vectorCache: input.vectorCache } : {})
  });
}

// --- the benchmark ---------------------------------------------------------

describe("recall scaling — embedding work", () => {
  it("embeds each candidate ONCE, then costs one embed per recall no matter how big the scope is", async () => {
    const log = createMemoryEventLog();
    corpus(log, 5, 100); // 500 memories, 100 of them readable by this scope
    const embedder = countingEmbedder();

    const first = await recall({ log, embedder, scopeId: "scope-0" });
    // Cold: one query embed + one per candidate IN SCOPE — never the other 400 memories.
    expect(embedder.calls).toBe(101);
    expect(first.items).toHaveLength(100);

    embedder.calls = 0;
    const second = await recall({ log, embedder, scopeId: "scope-0" });
    // Warm: the query, and nothing else. This is the wall the fix removes.
    expect(embedder.calls).toBe(1);
    expect(JSON.stringify(second)).toBe(JSON.stringify(first));
  });

  it("does not scale with the corpus: 10x the memories, identical work", async () => {
    const small = createMemoryEventLog();
    corpus(small, 5, 20); // 100 events, 20 readable
    const large = createMemoryEventLog();
    corpus(large, 50, 20); // 1,000 events, still 20 readable

    const smallEmbedder = countingEmbedder("model-small");
    const largeEmbedder = countingEmbedder("model-large");
    await recall({ log: small, embedder: smallEmbedder, scopeId: "scope-0" });
    await recall({ log: large, embedder: largeEmbedder, scopeId: "scope-0" });

    expect(smallEmbedder.calls).toBe(21);
    expect(largeEmbedder.calls).toBe(21);
  });

  it("embeds only what a WRITE added, not the scope, when a memory is appended between recalls", async () => {
    const log = createMemoryEventLog();
    corpus(log, 1, 50);
    const embedder = countingEmbedder();
    await recall({ log, embedder, scopeId: "scope-0" });

    embedder.calls = 0;
    log.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), recordedAt: NOW, content: { text: "a brand new lesson about deploy" } });
    await recall({ log, embedder, scopeId: "scope-0" });

    // 1 query + the 1 new memory: incremental, not another full pass.
    expect(embedder.calls).toBe(2);
  });
});

describe("recall scaling — durable cache across processes", () => {
  it("re-uses vectors written by an earlier process instead of re-embedding the scope", async () => {
    const log = createMemoryEventLog();
    corpus(log, 1, 40);
    const filePath = tempFile();

    const firstProcess = countingEmbedder("model-v1");
    const warm = await recall({ log, embedder: firstProcess, scopeId: "scope-0", vectorCache: createMemoryVectorJsonlStore({ filePath }) });
    expect(firstProcess.calls).toBe(41);

    // A fresh embedder instance + a fresh store instance over the same file is what a new process is:
    // no in-process memo survives, only what was written down.
    const secondProcess = countingEmbedder("model-v1");
    const cold = await recall({ log, embedder: secondProcess, scopeId: "scope-0", vectorCache: createMemoryVectorJsonlStore({ filePath }) });

    expect(secondProcess.calls).toBe(1);
    expect(JSON.stringify(cold)).toBe(JSON.stringify(warm));
  });

  it("never serves one model's vectors to another", async () => {
    const log = createMemoryEventLog();
    corpus(log, 1, 10);
    const filePath = tempFile();
    const store = createMemoryVectorJsonlStore({ filePath });

    const modelA = countingEmbedder("model-a");
    await recall({ log, embedder: modelA, scopeId: "scope-0", vectorCache: store });

    const modelB = countingEmbedder("model-b");
    await recall({ log, embedder: modelB, scopeId: "scope-0", vectorCache: store });
    // A different embedder id is a different key space: it pays its own cold pass, as it must.
    expect(modelB.calls).toBe(11);
  });

  it("refuses to persist vectors from an ANONYMOUS embedder", async () => {
    const log = createMemoryEventLog();
    corpus(log, 1, 5);
    const store = createMemoryVectorJsonlStore({ filePath: tempFile() });

    await recall({ log, embedder: countingEmbedder(null), scopeId: "scope-0", vectorCache: store });
    // Two unnamed models are indistinguishable, so nothing is written down to be confused later.
    expect(store.size).toBe(0);
  });

  it("uses the cache the LOG carries when the caller names none", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-recall-log-"));
    const filePath = join(root, "events.jsonl");
    const log = createMemoryEventLog({ filePath, fsync: false });
    corpus(log, 1, 12);

    await recall({ log, embedder: countingEmbedder("model-v1"), scopeId: "scope-0" });
    expect(log.vectorCache?.size).toBe(12);

    // A brand-new log over the same file is a restart; its sidecar is already warm.
    const restarted = createMemoryEventLog({ filePath, fsync: false });
    const afterRestart = countingEmbedder("model-v1");
    await recall({ log: restarted, embedder: afterRestart, scopeId: "scope-0" });
    expect(afterRestart.calls).toBe(1);
  });
});

describe("recall scaling — nothing about the answer changes", () => {
  it("reads a LEGACY event that has no cached vector alongside cached ones", async () => {
    const log = createMemoryEventLog();
    corpus(log, 1, 3);
    const legacy = log.append({
      kind: "claim",
      scope: scope("scope-0"),
      producer: producer(),
      recordedAt: NOW,
      content: { text: "kubernetes pod crash: written before vectors were ever cached" }
    });

    // A cache warmed for everything EXCEPT the legacy event — the state every existing log is in.
    const embedder = countingEmbedder("model-v1");
    const store = createMemoryVectorJsonlStore({ filePath: tempFile() });
    for (const event of log.list()) {
      if (event.id !== legacy.id) {
        store.put(memoryVectorCacheKey("model-v1", event.content?.text ?? ""), await embedder.embed(event.content?.text ?? ""));
      }
    }
    embedder.calls = 0;

    const packed = await recall({ log, embedder, scopeId: "scope-0", vectorCache: store });

    // Exactly one miss recomputed (plus the query) — the legacy memory is neither dropped nor fatal.
    expect(embedder.calls).toBe(2);
    expect(packed.items.map((item) => item.citation.eventId)).toContain(legacy.id);
    expect(packed.dropped).toEqual([]);

    // And it is identical to what a completely cold recall produces.
    const cold = await recall({ log, embedder: countingEmbedder("model-cold"), scopeId: "scope-0" });
    expect(JSON.stringify(cold)).toBe(JSON.stringify(packed));
  });

  it("keeps unverified/observe memories eligible — recall still does not filter by truth tier", async () => {
    const log = createMemoryEventLog();
    const observed = log.append({ kind: "observe", scope: scope("scope-0"), producer: producer(), recordedAt: NOW, content: { text: "kubernetes pod crash observed once" } });
    const claimed = log.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), recordedAt: NOW, content: { text: "kubernetes pod crash is an OOM" } });

    expect(log.effectiveTier(observed.id)).toBe("unverified");
    const packed = await recall({ log, embedder: countingEmbedder(), scopeId: "scope-0" });

    expect(packed.items.map((item) => item.citation.eventId).sort()).toEqual([observed.id, claimed.id].sort());
    expect(packed.items.every((item) => item.citation.tier === "unverified")).toBe(true);
  });

  it("packs the same context whether the candidates came from the scope index or a full scan", async () => {
    const log = createMemoryEventLog();
    corpus(log, 4, 25);
    const visible = new Set(["scope-1", "scope-2"]);

    const viaIndex = selectPackCandidatesFrom(log, visible);
    const viaScan = selectPackCandidates(log.list(), visible);
    expect(viaIndex.map((event) => event.id)).toEqual(viaScan.map((event) => event.id));

    const indexed = await packContextWithRecall(viaIndex, { tokenBudget: 1_000_000, now: NOW, log, embedder: countingEmbedder("a"), query: QUERY });
    const scanned = await packContextWithRecall(viaScan, { tokenBudget: 1_000_000, now: NOW, log, embedder: countingEmbedder("b"), query: QUERY });
    expect(JSON.stringify(indexed)).toBe(JSON.stringify(scanned));
  });

  it("still never crosses a scope boundary, warm cache or cold", async () => {
    const log = createMemoryEventLog();
    log.append({ kind: "claim", scope: scope("tenant-a"), producer: producer(), recordedAt: NOW, content: { text: "kubernetes pod crash in tenant A" } });
    log.append({ kind: "claim", scope: scope("tenant-b"), producer: producer(), recordedAt: NOW, content: { text: "kubernetes pod crash in tenant B" } });

    // One embedder (so one shared vector memo) used by both tenants: caching a vector must not make a
    // neighbour's MEMORY reachable — a vector is derived from text the reader already holds.
    const embedder = countingEmbedder("shared-model");
    const a = await recall({ log, embedder, scopeId: "tenant-a" });
    const b = await recall({ log, embedder, scopeId: "tenant-b" });

    expect(a.items).toHaveLength(1);
    expect(a.items[0]?.content).toContain("tenant A");
    expect(b.items).toHaveLength(1);
    expect(b.items[0]?.content).toContain("tenant B");
  });

  it("leaves the log's hash chain untouched by everything the read path caches", async () => {
    const root = mkdtempSync(join(tmpdir(), "omega-recall-chain-"));
    const log = createMemoryEventLog({ filePath: join(root, "events.jsonl"), fsync: false });
    corpus(log, 2, 5);
    expect(log.verifyChain().ok).toBe(true);

    await recall({ log, embedder: countingEmbedder("model-v1"), scopeId: "scope-0" });
    log.append({ kind: "claim", scope: scope("scope-0"), producer: producer(), recordedAt: NOW, content: { text: "kubernetes pod crash after caching" } });
    await recall({ log, embedder: countingEmbedder("model-v1"), scopeId: "scope-0" });

    expect(log.verifyChain()).toEqual({ ok: true, checkedEvents: 11 });
  });
});
