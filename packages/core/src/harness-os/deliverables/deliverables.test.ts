import { describe, expect, it } from "vitest";
import { mkdtempSync } from "node:fs";
import { appendFile, rm, writeFile } from "node:fs/promises";
import os from "node:os";
import path from "node:path";

import { createArtifactFs } from "../artifact/store.js";
import { createDeliverableRegistry } from "./registry.js";
import {
  DELIVERABLE_COMPARE_MAX_OUTPUT_BYTES,
  DELIVERABLE_COMPARE_MAX_SPEC_BYTES,
  DELIVERABLE_LINEAGE_MAX_DEPTH,
  createDeliverableStore,
  type DeliverableStore
} from "./store.js";
import { createFileDeliverableIndex, type DeliverableIndexEntry } from "./index-store.js";
import { createPassthroughGenerator } from "./passthrough.js";
import { DeliverableError } from "./errors.js";
import {
  DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
  type DeliverableArtifact,
  type DeliverableLineageEnvelope,
  type GeminiPort
} from "./types.js";

/** A no-op Gemini port: the passthrough generator never calls it, so the whole test is hermetic. */
const STUB_GEMINI: GeminiPort = {
  id: "stub:gemini",
  supports: ["text"],
  async generate() {
    return { content: "" };
  }
};

const ALICE = "acct-alice";
const BOB = "acct-bob";

function indexEntry(overrides: Partial<DeliverableIndexEntry> = {}): DeliverableIndexEntry {
  return {
    id: `sha256-${"1".repeat(64)}`,
    kind: "doc",
    title: "Owned document",
    meta: { createdAt: "2026-07-11T00:00:00.000Z", sourcePrompt: "test" },
    ...overrides
  };
}

async function withStore(fn: (store: DeliverableStore, root: string) => Promise<void>): Promise<void> {
  const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverables-"));
  try {
    const artifactFs = createArtifactFs({ root: path.join(root, "artifacts") });
    const registry = createDeliverableRegistry();
    const store = createDeliverableStore({
      artifactFs,
      registry,
      gemini: STUB_GEMINI,
      fallback: createPassthroughGenerator(),
      index: createFileDeliverableIndex(path.join(root, "index.jsonl"))
    });
    await fn(store, root);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

function makeOwnedStore(root: string): {
  readonly store: DeliverableStore;
  readonly index: ReturnType<typeof createFileDeliverableIndex>;
} {
  const index = createFileDeliverableIndex(path.join(root, "index.jsonl"), {
    defaultOwnerAccountId: ALICE
  });
  return {
    index,
    store: createDeliverableStore({
      artifactFs: createArtifactFs({ root: path.join(root, "artifacts") }),
      registry: createDeliverableRegistry(),
      gemini: STUB_GEMINI,
      fallback: createPassthroughGenerator(),
      index
    })
  };
}

function persistedEntry(
  artifact: DeliverableArtifact,
  lineage: DeliverableLineageEnvelope,
  ownerAccountId = ALICE
): DeliverableIndexEntry {
  return {
    id: artifact.id,
    kind: artifact.kind,
    title: artifact.title,
    ownerAccountId,
    meta: artifact.meta,
    lineage
  };
}

describe("DeliverableRegistry", () => {
  it("throws duplicate_kind unless replace is passed", () => {
    const registry = createDeliverableRegistry();
    registry.register(createPassthroughGenerator("deck"));
    expect(() => registry.register(createPassthroughGenerator("deck"))).toThrow(DeliverableError);
    expect(() => registry.register(createPassthroughGenerator("deck"), { replace: true })).not.toThrow();
    expect(registry.has("deck")).toBe(true);
    expect(() => registry.require("site")).toThrow(/No deliverable generator/);
  });
});

describe("DeliverableIndex ownership", () => {
  it("persists independent owner rows for the same content id across restart", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-index-"));
    const filePath = path.join(root, "index.jsonl");
    try {
      const first = createFileDeliverableIndex(filePath, { defaultOwnerAccountId: ALICE });
      const id = indexEntry().id;
      await first.withOwner(ALICE, () => first.put(indexEntry({ id, title: "Alice copy" })));
      await first.withOwner(BOB, () => first.put(indexEntry({ id, title: "Bob copy" })));

      const restarted = createFileDeliverableIndex(filePath, { defaultOwnerAccountId: ALICE });
      expect(await restarted.canAccess(ALICE, id)).toBe(true);
      expect(await restarted.canAccess(BOB, id)).toBe(true);
      expect(await restarted.get(id)).toBeUndefined(); // ambiguous owner metadata is never selected unscoped
      expect((await restarted.withOwner(ALICE, () => restarted.list())).map((entry) => entry.title)).toEqual([
        "Alice copy"
      ]);
      expect((await restarted.withOwner(BOB, () => restarted.list())).map((entry) => entry.title)).toEqual([
        "Bob copy"
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed for ownerless legacy rows unless a migration owner is explicit", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-index-"));
    const filePath = path.join(root, "index.jsonl");
    const legacy = indexEntry({ title: "Legacy" });
    try {
      await writeFile(filePath, `${JSON.stringify(legacy)}\n`, "utf8");

      const closed = createFileDeliverableIndex(filePath, { defaultOwnerAccountId: ALICE });
      expect(await closed.canAccess(ALICE, legacy.id)).toBe(false);
      expect(await closed.withOwner(ALICE, () => closed.list())).toEqual([]);

      const migrated = createFileDeliverableIndex(filePath, {
        defaultOwnerAccountId: ALICE,
        legacyOwnerAccountId: ALICE
      });
      expect(await migrated.canAccess(ALICE, legacy.id)).toBe(true);
      expect(await migrated.canAccess(BOB, legacy.id)).toBe(false);
      expect((await migrated.withOwner(ALICE, () => migrated.list()))[0]?.ownerAccountId).toBe(ALICE);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("DeliverableStore (passthrough fallback)", () => {
  it("create → content-addressed id, spec, html, meta", async () => {
    await withStore(async (store) => {
      const artifact = await store.create({ kind: "deck", prompt: "a Series A pitch", taskId: "t-1" });
      expect(artifact.id).toMatch(/^sha256-[0-9a-f]{64}$/);
      expect(artifact.kind).toBe("deck");
      expect(artifact.title.length).toBeGreaterThan(0);
      expect(artifact.html?.startsWith("<!doctype html>")).toBe(true);
      expect(artifact.meta.taskId).toBe("t-1");
      expect(artifact.meta.sourcePrompt).toBe("a Series A pitch");
      expect(artifact.meta.model).toBe("stub:gemini");
    });
  });

  it("id is a stable content-address of {kind, spec} (reproducible)", async () => {
    await withStore(async (store) => {
      const a = await store.create({ kind: "doc", prompt: "identical prompt" });
      const b = await store.create({ kind: "doc", prompt: "identical prompt" });
      expect(a.id).toBe(b.id); // deterministic spec ⇒ same hash
      const other = await store.create({ kind: "site", prompt: "identical prompt" });
      expect(other.id).not.toBe(a.id); // kind is part of the address
    });
  });

  it("get round-trips a stored deliverable (integrity-verified) and re-renders", async () => {
    await withStore(async (store) => {
      const created = await store.create({ kind: "viz", prompt: "chart the funnel" });
      const got = await store.get(created.id);
      expect(got.id).toBe(created.id);
      expect(got.kind).toBe("viz");
      expect(got.title).toBe(created.title);
      expect(got.html?.startsWith("<!doctype html>")).toBe(true);
      expect(got.meta.sourcePrompt).toBe("chart the funnel");
      expect(await store.has(created.id)).toBe(true);
    });
  });

  it("get theme opt renders dark", async () => {
    await withStore(async (store) => {
      const created = await store.create({ kind: "doc", prompt: "x" });
      const dark = await store.get(created.id, { theme: "dark" });
      expect(dark.html).toContain("color-scheme: dark");
    });
  });

  it("list filters by taskId, newest first", async () => {
    await withStore(async (store) => {
      const one = await store.create({ kind: "doc", prompt: "one", taskId: "task-A" });
      const two = await store.create({ kind: "sheet", prompt: "two", taskId: "task-A" });
      await store.create({ kind: "doc", prompt: "three", taskId: "task-B" });
      const forA = await store.list({ taskId: "task-A" });
      expect(forA.map((e) => e.id)).toEqual([two.id, one.id]);
      const all = await store.list();
      expect(all.length).toBe(3);
    });
  });

  it("export falls back to self-contained HTML", async () => {
    await withStore(async (store) => {
      const created = await store.create({ kind: "doc", prompt: "export me" });
      const exported = await store.export(created.id, "html");
      expect(exported.mime).toContain("text/html");
      expect(exported.filename).toMatch(/\.html$/);
      expect(new TextDecoder().decode(exported.bytes)).toContain("<!doctype html>");
    });
  });

  it("get 404s an absent id and rejects a malformed id", async () => {
    await withStore(async (store) => {
      await expect(store.get(`sha256-${"a".repeat(64)}`)).rejects.toMatchObject({ code: "not_found" });
      await expect(store.get("not-an-id")).rejects.toMatchObject({ code: "invalid_request" });
      expect(await store.has("not-an-id")).toBe(false);
    });
  });

  it("create rejects an empty prompt and an unknown kind", async () => {
    await withStore(async (store) => {
      await expect(store.create({ kind: "doc", prompt: "   " })).rejects.toMatchObject({ code: "invalid_request" });
      await expect(store.create({ kind: "nope" as never, prompt: "x" })).rejects.toMatchObject({ code: "invalid_request" });
    });
  });

  it("EDIT-IN-PLACE: create with a pre-built spec persists it directly to a NEW content-hash id", async () => {
    await withStore(async (store) => {
      const original = await store.create({ kind: "doc", prompt: "a short memo about Q3 hiring" });
      // Persist an EDITED spec (no generation) — a new version, content-addressed.
      const editedSpec = { ...(original.spec as object), title: "EDITED — Q3 hiring memo" };
      const version = await store.create({ kind: "doc", spec: editedSpec, title: "EDITED — Q3 hiring memo" });
      expect(version.id).not.toBe(original.id); // re-addressed
      expect(version.id).toMatch(/^sha256-[0-9a-f]{64}$/);
      expect(version.meta.sourcePrompt).toBe("(edited)");
      // The exact same spec re-persists to the SAME id (content-address is deterministic).
      const again = await store.create({ kind: "doc", spec: editedSpec, title: "EDITED — Q3 hiring memo" });
      expect(again.id).toBe(version.id);
      // And it is fetchable + integrity-verified.
      expect((await store.get(version.id)).id).toBe(version.id);
    });
  });
});

describe("DeliverableStore version lineage", () => {
  it("persists an owner-only current-to-root chain across restart and bounds returned rows", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-lineage-"));
    try {
      const first = makeOwnedStore(root);
      const original = await first.index.withOwner(ALICE, () =>
        first.store.create({ kind: "sheet", prompt: "Q3 forecast" })
      );
      const child = await first.index.withOwner(ALICE, () =>
        first.store.create({
          kind: "sheet",
          spec: { ...(original.spec as object), revision: 2 },
          title: "Q3 forecast v2",
          parentId: original.id
        })
      );
      const current = await first.index.withOwner(ALICE, () =>
        first.store.create({
          kind: "sheet",
          spec: { ...(child.spec as object), revision: 3 },
          title: "Q3 forecast v3",
          parentId: child.id
        })
      );

      const bounded = await first.index.withOwner(ALICE, () => first.store.versions(current.id, { limit: 2 }));
      expect(bounded).toMatchObject({
        rootId: original.id,
        currentId: current.id,
        total: 3,
        limit: 2,
        truncated: true
      });
      expect(bounded.versions.map((version) => [version.id, version.ordinal])).toEqual([
        [current.id, 3],
        [child.id, 2]
      ]);
      await expect(first.index.withOwner(BOB, () => first.store.versions(current.id))).rejects.toMatchObject({
        code: "not_found"
      });

      const restarted = makeOwnedStore(root);
      const lineage = await restarted.index.withOwner(ALICE, () => restarted.store.versions(current.id));
      expect(lineage.versions.map((version) => version.id)).toEqual([current.id, child.id, original.id]);
      expect(lineage.versions[2]?.lineage).toEqual({
        protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION,
        rootId: original.id
      });
      const recoveredFromRoot = await restarted.index.withOwner(ALICE, () => restarted.store.versions(original.id));
      expect(recoveredFromRoot.currentId).toBe(current.id);
      expect(recoveredFromRoot.versions.map((version) => version.id)).toEqual([current.id, child.id, original.id]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("rejects a child before it would exceed the durable lineage depth bound", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-lineage-depth-"));
    try {
      const owned = makeOwnedStore(root);
      let parent = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "doc", prompt: "Bounded lineage" })
      );
      for (let revision = 1; revision < DELIVERABLE_LINEAGE_MAX_DEPTH; revision += 1) {
        parent = await owned.index.withOwner(ALICE, () =>
          owned.store.create({
            kind: "doc",
            spec: { ...(parent.spec as object), revision },
            title: "Bounded lineage",
            parentId: parent.id
          })
        );
      }

      expect((await owned.index.withOwner(ALICE, () => owned.store.versions(parent.id))).total)
        .toBe(DELIVERABLE_LINEAGE_MAX_DEPTH);
      await expect(
        owned.index.withOwner(ALICE, () =>
          owned.store.create({
            kind: "doc",
            spec: { ...(parent.spec as object), revision: DELIVERABLE_LINEAGE_MAX_DEPTH },
            title: "Bounded lineage",
            parentId: parent.id
          })
        )
      ).rejects.toMatchObject({ code: "payload_too_large" });
      expect((await owned.index.withOwner(ALICE, () => owned.store.list())).length)
        .toBe(DELIVERABLE_LINEAGE_MAX_DEPTH);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }, 20_000);

  it("rejects unknown, foreign, and cross-kind parents before a child becomes enumerable", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-parent-"));
    try {
      const owned = makeOwnedStore(root);
      const aliceParent = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", prompt: "Alice sheet" })
      );
      const bobParent = await owned.index.withOwner(BOB, () =>
        owned.store.create({ kind: "sheet", prompt: "Bob sheet" })
      );
      const childSpec = { title: "private edit", rows: [[1]] };

      await expect(
        owned.index.withOwner(ALICE, () =>
          owned.store.create({ kind: "sheet", spec: childSpec, parentId: bobParent.id })
        )
      ).rejects.toMatchObject({ code: "not_found" });
      await expect(
        owned.index.withOwner(ALICE, () =>
          owned.store.create({ kind: "doc", spec: childSpec, parentId: aliceParent.id })
        )
      ).rejects.toMatchObject({ code: "lineage_conflict" });
      await expect(
        owned.index.withOwner(ALICE, () =>
          owned.store.create({ kind: "sheet", spec: childSpec, parentId: `sha256-${"f".repeat(64)}` })
        )
      ).rejects.toMatchObject({ code: "not_found" });
      expect((await owned.index.withOwner(ALICE, () => owned.store.list())).map((entry) => entry.id)).toEqual([
        aliceParent.id
      ]);
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("does not fabricate self-edges or contradictory ancestry for duplicate content saves", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-duplicate-"));
    try {
      const owned = makeOwnedStore(root);
      const original = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", prompt: "Original" })
      );
      const unchanged = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", spec: original.spec, parentId: original.id })
      );
      expect(unchanged.id).toBe(original.id);
      expect((await owned.index.withOwner(ALICE, () => owned.store.versions(original.id))).total).toBe(1);

      const spec = { ...(original.spec as object), revision: 2 };
      const first = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", spec, parentId: original.id })
      );
      const duplicate = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", spec, parentId: original.id })
      );
      expect(duplicate.id).toBe(first.id);
      expect((await owned.index.withOwner(ALICE, () => owned.store.versions(first.id))).versions.map((v) => v.id)).toEqual([
        first.id,
        original.id
      ]);

      const sibling = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", spec: { ...(original.spec as object), revision: "sibling" }, parentId: original.id })
      );
      expect((await owned.index.withOwner(ALICE, () => owned.store.versions(original.id))).currentId).toBe(sibling.id);
      const concurrentBranches = await Promise.all([
        owned.index.withOwner(ALICE, () =>
          owned.store.create({ kind: "sheet", spec: { ...(original.spec as object), revision: "branch-a" }, parentId: original.id })
        ),
        owned.index.withOwner(ALICE, () =>
          owned.store.create({ kind: "sheet", spec: { ...(original.spec as object), revision: "branch-b" }, parentId: original.id })
        )
      ]);
      const liveHead = (await owned.index.withOwner(ALICE, () => owned.store.versions(original.id))).currentId;
      expect(concurrentBranches.map((branch) => branch.id)).toContain(liveHead);
      const restarted = makeOwnedStore(root);
      expect((await restarted.index.withOwner(ALICE, () => restarted.store.versions(original.id))).currentId).toBe(liveHead);
      await expect(
        owned.index.withOwner(ALICE, () => owned.store.create({ kind: "sheet", spec, parentId: sibling.id }))
      ).rejects.toMatchObject({ code: "lineage_conflict" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });

  it("fails closed on malformed envelopes, cycles, and cross-root persisted data", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-corrupt-lineage-"));
    const indexPath = path.join(root, "index.jsonl");
    try {
      const first = makeOwnedStore(root);
      const a = await first.index.withOwner(ALICE, () => first.store.create({ kind: "doc", prompt: "a" }));
      const b = await first.index.withOwner(ALICE, () => first.store.create({ kind: "doc", prompt: "b" }));
      const c = await first.index.withOwner(ALICE, () => first.store.create({ kind: "doc", prompt: "c" }));

      await appendFile(
        indexPath,
        `${JSON.stringify({
          ...persistedEntry(b, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: b.id }),
          lineage: { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: a.id, parentId: a.id, extra: true }
        })}\n`,
        "utf8"
      );
      const malformed = makeOwnedStore(root);
      await expect(malformed.index.withOwner(ALICE, () => malformed.store.versions(b.id))).rejects.toMatchObject({
        code: "not_found"
      });

      await writeFile(
        indexPath,
        [
          persistedEntry(a, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: a.id }),
          persistedEntry(b, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: a.id, parentId: c.id }),
          persistedEntry(c, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: a.id, parentId: b.id })
        ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
        "utf8"
      );
      const cyclic = makeOwnedStore(root);
      await expect(cyclic.index.withOwner(ALICE, () => cyclic.store.versions(b.id))).rejects.toMatchObject({
        code: "invalid_lineage"
      });

      await writeFile(
        indexPath,
        [
          persistedEntry(a, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: a.id }),
          persistedEntry(b, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: a.id, parentId: c.id }),
          persistedEntry(c, { protocol: DELIVERABLE_LINEAGE_PROTOCOL_VERSION, rootId: c.id })
        ].map((entry) => JSON.stringify(entry)).join("\n") + "\n",
        "utf8"
      );
      const crossRoot = makeOwnedStore(root);
      await expect(crossRoot.index.withOwner(ALICE, () => crossRoot.store.versions(b.id))).rejects.toMatchObject({
        code: "invalid_lineage"
      });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});

describe("DeliverableStore structural comparison", () => {
  it("returns bounded JSON Pointer changes and rejects cross-root or oversized specs", async () => {
    const root = mkdtempSync(path.join(os.tmpdir(), "omega-deliverable-diff-"));
    try {
      const owned = makeOwnedStore(root);
      const seed = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", prompt: "Forecast seed" })
      );
      const original = await owned.index.withOwner(ALICE, () =>
        owned.store.create({
          kind: "sheet",
          spec: { ...(seed.spec as object), title: "Forecast", rows: [["Jan", 8_000]], note: "draft" },
          title: "Forecast",
          parentId: seed.id
        })
      );
      const current = await owned.index.withOwner(ALICE, () =>
        owned.store.create({
          kind: "sheet",
          spec: {
            ...(original.spec as object),
            rows: [["Jan", 9_000], ["Feb", 10_000]],
            approved: true,
            note: undefined
          },
          title: "Forecast",
          parentId: original.id
        })
      );
      const comparison = await owned.index.withOwner(ALICE, () =>
        owned.store.compare({ baseId: original.id, targetId: current.id })
      );
      expect(comparison.equal).toBe(false);
      expect(comparison.changes.map((change) => [change.operation, change.path])).toEqual([
        ["add", "/approved"],
        ["remove", "/note"],
        ["replace", "/rows/0/1"],
        ["add", "/rows/1"]
      ]);

      const bounded = await owned.index.withOwner(ALICE, () =>
        owned.store.compare({ baseId: original.id, targetId: current.id, maxChanges: 1 })
      );
      expect(bounded.changes).toHaveLength(1);
      expect(bounded).toMatchObject({ truncated: true, truncationReasons: ["max_changes"] });

      const payloadBase = await owned.index.withOwner(ALICE, () =>
        owned.store.create({
          kind: "sheet",
          spec: {
            kind: "sheet",
            title: "Payload base",
            prompt: "payload bound",
            values: Array.from({ length: 200 }, () => "a".repeat(900))
          },
          title: "Payload base",
          parentId: current.id
        })
      );
      const payloadTarget = await owned.index.withOwner(ALICE, () =>
        owned.store.create({
          kind: "sheet",
          spec: {
            kind: "sheet",
            title: "Payload target",
            prompt: "payload bound",
            values: Array.from({ length: 200 }, () => "b".repeat(900))
          },
          title: "Payload target",
          parentId: payloadBase.id
        })
      );
      const payloadBounded = await owned.index.withOwner(ALICE, () =>
        owned.store.compare({ baseId: payloadBase.id, targetId: payloadTarget.id, maxChanges: 200 })
      );
      expect(payloadBounded.truncated).toBe(true);
      expect(payloadBounded.truncationReasons).toContain("max_payload");
      expect(new TextEncoder().encode(JSON.stringify(payloadBounded)).byteLength).toBeLessThanOrEqual(
        DELIVERABLE_COMPARE_MAX_OUTPUT_BYTES
      );

      const otherRoot = await owned.index.withOwner(ALICE, () =>
        owned.store.create({ kind: "sheet", prompt: "Other" })
      );
      await expect(
        owned.index.withOwner(ALICE, () => owned.store.compare({ baseId: original.id, targetId: otherRoot.id }))
      ).rejects.toMatchObject({ code: "lineage_conflict" });

      const huge = await owned.index.withOwner(ALICE, () =>
        owned.store.create({
          kind: "sheet",
          spec: {
            ...(original.spec as object),
            title: "Huge",
            value: "x".repeat(DELIVERABLE_COMPARE_MAX_SPEC_BYTES + 1)
          },
          title: "Huge",
          parentId: original.id
        })
      );
      await expect(
        owned.index.withOwner(ALICE, () => owned.store.compare({ baseId: original.id, targetId: huge.id }))
      ).rejects.toMatchObject({ code: "payload_too_large" });
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  });
});
