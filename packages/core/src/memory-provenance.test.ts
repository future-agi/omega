import { describe, expect, it } from "vitest";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_MEMORY_PROVENANCE_PROTOCOL,
  createProvenanceStampingMemoryStore,
  defaultMemoryWriteConflictPolicy,
  readMemoryProvenance,
  stampMemoryProvenance,
  summarizeMemoryProvenance
} from "@omega/memory/machinery";
import {
  InMemoryMemoryStore,
  createMemoryConflictPolicyReview,
  createMemoryConflictReview,
  createMemoryRecord,
  isMemoryConnector
} from "@omega/memory/stores";
import type { MemoryLink } from "@omega/memory/stores";
import { createLocalUnifiedMind } from "./unified-mind.js";

const FIXED = "2026-06-17T00:00:00.000Z";
const clock = () => FIXED;

describe("stampMemoryProvenance", () => {
  it("adds a validated provenance header and preserves existing metadata", () => {
    const input = { content: "x", scope: "workspace" as const, workspaceId: "ws-fixture", tags: [], importance: 0.5, metadata: { keep: 1 } };
    const stamped = stampMemoryProvenance(input, { source: "learning", writerAgentId: "a1", now: clock });
    expect(stamped.metadata?.keep).toBe(1);
    const provenance = readMemoryProvenance(stamped);
    expect(provenance).toEqual({
      protocol: OMEGA_MEMORY_PROVENANCE_PROTOCOL,
      source: "learning",
      writtenAt: FIXED,
      writerAgentId: "a1"
    });
  });

  it("does not mutate the input record", () => {
    const input = { content: "x", scope: "workspace" as const, workspaceId: "ws-fixture", tags: [], importance: 0.5 };
    stampMemoryProvenance(input, { source: "runtime", now: clock });
    expect((input as { metadata?: unknown }).metadata).toBeUndefined();
  });

  it("defaults source to unknown when unspecified", () => {
    const stamped = stampMemoryProvenance({ metadata: {} }, { now: clock });
    expect(readMemoryProvenance(stamped)?.source).toBe("unknown");
  });

  it("preserveExisting keeps the original author stamp", () => {
    const first = stampMemoryProvenance({ metadata: {} }, { source: "user", writerAgentId: "human", now: clock });
    const second = stampMemoryProvenance(first, { source: "learning", writerAgentId: "bot", preserveExisting: true, now: clock });
    expect(readMemoryProvenance(second)?.source).toBe("user");
    expect(readMemoryProvenance(second)?.writerAgentId).toBe("human");
  });

  it("without preserveExisting, re-stamping records the current write", () => {
    const first = stampMemoryProvenance({ metadata: {} }, { source: "user", now: clock });
    const second = stampMemoryProvenance(first, { source: "learning", now: clock });
    expect(readMemoryProvenance(second)?.source).toBe("learning");
  });
});

describe("readMemoryProvenance", () => {
  it("returns undefined for missing or malformed metadata", () => {
    expect(readMemoryProvenance({})).toBeUndefined();
    expect(readMemoryProvenance({ metadata: {} })).toBeUndefined();
    expect(readMemoryProvenance({ metadata: { provenance: "nope" } })).toBeUndefined();
    expect(readMemoryProvenance({ metadata: { provenance: { protocol: "other" } } })).toBeUndefined();
    expect(readMemoryProvenance({ metadata: { provenance: { protocol: OMEGA_MEMORY_PROVENANCE_PROTOCOL } } })).toBeUndefined();
  });
});

describe("summarizeMemoryProvenance", () => {
  it("formats a one-line summary", () => {
    const stamped = stampMemoryProvenance({ metadata: {} }, { source: "tool", writerAgentId: "a1", gateStatus: "admitted", reviewId: "r1", now: clock });
    expect(summarizeMemoryProvenance(stamped)).toBe(`source=tool writer=a1 gate=admitted review=r1 at=${FIXED}`);
  });
  it("reports (none) for unstamped records", () => {
    expect(summarizeMemoryProvenance({})).toBe("provenance: (none)");
  });
});

describe("createProvenanceStampingMemoryStore", () => {
  it("stamps every put and preserves the full connector surface", async () => {
    const inner = new InMemoryMemoryStore();
    const store = createProvenanceStampingMemoryStore(inner, { source: "society", writerAgentId: "team-a", now: clock });
    // The decorator must still look like a MemoryConnector (so the runtime write-gate's listLinks path works).
    expect(isMemoryConnector(store)).toBe(true);
    const record = await store.put({ content: "society lesson", scope: "workspace", workspaceId: "ws-fixture", tags: ["ops"], importance: 0.7 });
    const provenance = readMemoryProvenance(record);
    expect(provenance?.source).toBe("society");
    expect(provenance?.writerAgentId).toBe("team-a");
    // Delegated read methods see the stamped record.
    const listed = await store.list();
    expect(readMemoryProvenance(listed[0]!)?.source).toBe("society");
    // A delegated connector-only method works through the proxy.
    const links = await store.listLinks();
    expect(Array.isArray(links)).toBe(true);
  });
});

describe("defaultMemoryWriteConflictPolicy (the fail-closed shipping posture)", () => {
  it("admits a benign write into a clean store (no false positives on volume)", () => {
    // A handful of unrelated records, no conflict links → no high-risk clusters → passed.
    const records = Array.from({ length: 6 }, (_, i) =>
      createMemoryRecord({ content: `fact ${i}`, scope: "workspace", workspaceId: "ws-fixture", tags: [], importance: 0.5 })
    );
    const review = createMemoryConflictReview({ records, blocks: [], links: [] });
    const policy = createMemoryConflictPolicyReview(review, defaultMemoryWriteConflictPolicy());
    expect(policy.status).toBe("passed");
  });

  it("BLOCKS a write into a store carrying an unreviewed high-risk contradiction", () => {
    const a = createMemoryRecord({ content: "the port is 8080", scope: "workspace", workspaceId: "ws-fixture", tags: [], importance: 0.9 });
    const b = createMemoryRecord({ content: "the port is 9090", scope: "workspace", workspaceId: "ws-fixture", tags: [], importance: 0.9 });
    const link: MemoryLink = {
      id: "link_contra_1",
      sourceId: a.id,
      targetId: b.id,
      kind: "contradicts",
      weight: 1,
      createdAt: "2026-06-17T00:00:00.000Z"
    };
    const review = createMemoryConflictReview({ records: [a, b], blocks: [], links: [link] });
    const policy = createMemoryConflictPolicyReview(review, defaultMemoryWriteConflictPolicy());
    expect(policy.status).toBe("blocked");
    expect(policy.gates.find((gate) => gate.name === "high_risk_clusters_reviewed")?.status).toBe("failed");
  });
});

describe("unified mind provenance wiring", () => {
  it("stamps writes through the shared mind by default", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mind-prov-"));
    try {
      const mind = createLocalUnifiedMind(dir, { writerAgentId: "mind-agent" });
      const record = await mind.memory.put({ content: "shared fact", scope: "workspace", workspaceId: "ws-fixture", tags: [], importance: 0.5 });
      const provenance = readMemoryProvenance(record);
      expect(provenance?.source).toBe("unified-mind");
      expect(provenance?.writerAgentId).toBe("mind-agent");
      // Durable: re-open the same dir and the stamp survives.
      const reopened = createLocalUnifiedMind(dir);
      const listed = await reopened.memory.list();
      expect(readMemoryProvenance(listed[0]!)?.source).toBe("unified-mind");
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });

  it("stampProvenance:false yields unstamped records", async () => {
    const dir = mkdtempSync(join(tmpdir(), "omega-mind-noprov-"));
    try {
      const mind = createLocalUnifiedMind(dir, { stampProvenance: false });
      const record = await mind.memory.put({ content: "plain fact", scope: "workspace", workspaceId: "ws-fixture", tags: [], importance: 0.5 });
      expect(readMemoryProvenance(record)).toBeUndefined();
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
