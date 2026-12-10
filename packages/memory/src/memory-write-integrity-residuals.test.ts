/**
 * RESIDUAL REGRESSION TESTS — the defects a red-team attack found still open AFTER the first D1–D4 repair.
 *
 * Each `it` below fails on the code as it stood at commit `60b6b715`. The header of each `describe` quotes
 * the measured pre-fix output that motivated it, so a reader can tell a real reproduction from a fixture.
 *
 * The four groups, worst first:
 *
 *   D1r  `matchesScopedIdentity` case "agent" was fail-OPEN, and `put()` accepted records that named a
 *        tenant dimension without naming the tenant. Together: a record readable by EVERY tenant.
 *   D2r  `typeof x === "number"` is not the read path's predicate — JSON is. NaN/Infinity passed the write
 *        guard and serialized to `null`, which the load guard rejects: accept-then-erase, in D2's own field.
 *        Blocks and links had no write guard at all.
 *   D3r  the lock file WAS the publication file, and staleness broke it with no ownership check, so a
 *        stalled writer published another writer's empty lock over the memory document and reported
 *        success. Separately, the external merge was INSERT-ONLY, so in-place updates were silently
 *        reverted by any unrelated later write.
 *   D4r  the dedupe was a read-then-write with no turn, and both real call sites are fire-and-forget.
 */

import { mkdtemp, readFile, rm, stat, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, describe, expect, it } from "vitest";
import { FileMemoryStore, createMemoryBlock, createMemoryLink } from "./stores/memory.js";
import { MemoryFileLockError, writeFileExclusively } from "./memory-file-lock.js";
import { recordOperationalLesson } from "./memory-operational-lessons.js";
import { createBitemporalEnvelope } from "./temporal/index.js";
import type { MemoryBlock, MemoryLink, MemoryRecord } from "./types.js";

const dirs: string[] = [];

async function scratchFile(name: string): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-memory-residual-"));
  dirs.push(dir);
  return path.join(dir, name);
}

afterAll(async () => {
  for (const dir of dirs) {
    await rm(dir, { recursive: true, force: true });
  }
});

/**
 * D1 RESIDUAL. Measured at `60b6b715` with a real `FileMemoryStore`:
 *
 *   A2_admission_verdict={"admitted":true}
 *   A2_leaked="The recovery passphrase for the Vega Cluster is BLUEHERON42"
 *   A3b_written_scope=agent agentId=shared-default-agent workspaceId=(none)
 *   A3b_leaked="AVOID: deploy to the Vega Cluster with token BLUEHERON42 — 403"
 *   B5_workspace_without_workspaceId_rejected=false
 *   B5_agent_without_agentId_rejected=false
 */
describe("D1 residual: no record can be written without the tenant its scope names", () => {
  const unbound: [string, Partial<MemoryRecord>, RegExp][] = [
    ["workspace", { scope: "workspace" }, /workspace-scoped record must carry workspaceId/],
    ["agent", { scope: "agent" }, /agent-scoped record must carry agentId/],
    ["user", { scope: "user" }, /user-scoped record must carry ownerId/],
    ["org", { scope: "org" }, /org-scoped record must carry orgId/],
    ["session", { scope: "session" }, /session-scoped record must carry sessionId/]
  ];

  for (const [scope, patch, message] of unbound) {
    it(`refuses an unbound ${scope}-scoped record at put(), where the caller still exists to be told`, async () => {
      const store = new FileMemoryStore(await scratchFile(`unbound-${scope}.json`));
      await expect(
        store.put({
          content: "The recovery passphrase for the Vega Cluster is BLUEHERON42",
          tags: ["secret"],
          importance: 0.9,
          ...patch
        } as unknown as Omit<MemoryRecord, "id" | "createdAt" | "updatedAt">)
      ).rejects.toThrow(message);
    });
  }

  it("still accepts a global record, which binds to nothing BY DESIGN", async () => {
    const store = new FileMemoryStore(await scratchFile("global.json"));
    const stored = await store.put({
      scope: "global",
      content: "Omega ships on Node 22.",
      tags: [],
      importance: 0.4
    });
    expect(stored.id).toMatch(/^mem_/);
  });

  it("fails CLOSED on the agent scope: a query that names no agent admits nothing", async () => {
    const store = new FileMemoryStore(await scratchFile("agent-closed.json"));
    await store.put({
      scope: "agent",
      agentId: "agent-alpha",
      content: "TENANT-A-SECRET-acme-margin-is-42-percent",
      tags: ["secret"],
      importance: 0.9
    });
    // Pre-fix this returned the record: `query.agentId === undefined || record.agentId === undefined || …`.
    expect(await store.search({ scopes: ["agent"], text: "acme margin" })).toHaveLength(0);
    expect(await store.search({ scopes: ["agent"], agentId: "agent-bravo", text: "acme margin" })).toHaveLength(0);
    // And the owner still reads its own.
    expect(await store.search({ scopes: ["agent"], agentId: "agent-alpha", text: "acme margin" })).toHaveLength(1);
  });

  it("closes the exact hole the D4 fix opened: a machine-written lesson is agent-BOUND or refused", async () => {
    const store = new FileMemoryStore(await scratchFile("lesson-bound.json"));
    const result = await recordOperationalLesson(store, {
      agentId: "shared-default-agent",
      content: "AVOID: deploy to the Vega Cluster with token BLUEHERON42 — 403",
      tags: ["failure"],
      importance: 0.9
    });
    expect(result.record.scope).toBe("agent");
    expect(result.record.agentId).toBe("shared-default-agent");
    // A different agent cannot read it, and neither can an unscoped query.
    expect(await store.search({ scopes: ["agent"], agentId: "other-agent", text: "Vega Cluster" })).toHaveLength(0);
    expect(await store.search({ scopes: ["agent"], text: "Vega Cluster" })).toHaveLength(0);
  });
});

/**
 * D2 RESIDUAL. Measured at `60b6b715`:
 *
 *   importance=NaN -> put() RESOLVED -> on disk "importance": null -> FRESH instance recall 0
 *   scope not a MemoryScope: createBlock RESOLVED -> on disk 1, FRESH listBlocks: 0
 *   weight NaN:              createLink  RESOLVED -> on disk 1, FRESH listLinks:  0
 */
describe("D2 residual: the write guard is the READ path's predicate, not `typeof number`", () => {
  for (const value of [Number.NaN, Number.POSITIVE_INFINITY, Number.NEGATIVE_INFINITY]) {
    it(`refuses importance ${String(value)}, which JSON writes as null and the load guard then drops`, async () => {
      const file = await scratchFile(`nonfinite-${String(value)}.json`);
      const store = new FileMemoryStore(file);
      await expect(
        store.put({
          scope: "workspace",
          workspaceId: "ws",
          content: "TAUGHT POLICY: vendor invoices are net-45",
          tags: ["policy"],
          importance: value
        })
      ).rejects.toThrow(/importance must be finite/);
      await expect(readFile(file, "utf8")).rejects.toThrow(/ENOENT/);
    });
  }

  it("refuses a block whose scope the load guard would reject, instead of erasing it later", () => {
    expect(() =>
      createMemoryBlock({
        label: "persona",
        content: "terse, always cites sources",
        scope: "not-a-scope" as unknown as MemoryBlock["scope"]
      })
    ).toThrow(/scope must be a memory scope/);
  });

  it("refuses a block with a non-finite limit", () => {
    expect(() =>
      createMemoryBlock({ label: "persona", content: "terse", scope: "workspace", limit: Number.NaN })
    ).toThrow(/limit must be a finite number/);
  });

  it("refuses a link with a NaN weight, which Math.min/Math.max PROPAGATE rather than clamp", () => {
    expect(Math.max(0, Math.min(1, Number.NaN))).toBeNaN();
    expect(() =>
      createMemoryLink({ sourceId: "a", targetId: "b", kind: "supports", weight: Number.NaN })
    ).toThrow(/weight must be finite/);
  });

  it("refuses a link whose kind the load guard would reject", () => {
    expect(() =>
      createMemoryLink({
        sourceId: "a",
        targetId: "b",
        kind: "invented-kind" as unknown as MemoryLink["kind"]
      })
    ).toThrow(/kind must be a memory link kind/);
  });

  it("keeps a well-formed block and link storable, so the guard is not just a wall", async () => {
    const file = await scratchFile("blocks-links.json");
    const store = new FileMemoryStore(file);
    const block = await store.createBlock({ label: "persona", content: "terse", scope: "workspace" });
    const a = await store.put({ scope: "global", content: "alpha", tags: [], importance: 0.5 });
    const b = await store.put({ scope: "global", content: "bravo", tags: [], importance: 0.5 });
    await store.createLink({ sourceId: a.id, targetId: b.id, kind: "supports" });
    const fresh = new FileMemoryStore(file);
    expect((await fresh.listBlocks()).map((entry) => entry.id)).toEqual([block.id]);
    expect(await fresh.listLinks()).toHaveLength(1);
  });
});

/**
 * D3 RESIDUAL — the lock steal. Measured at `60b6b715` with two REAL `FileMemoryStore.put()` calls and
 * `SIGSTOP` as the only intervention:
 *
 *   victim reported: "RESOLVED"
 *   memory document after the victim's rename: 0 bytes, UNPARSEABLE
 *   FINAL: DOCUMENT UNREADABLE — 0 bytes; all 800 taught facts unreachable
 *
 * The mechanism needs no signals to drive: break the victim's lock while it is building, exactly as the
 * staleness rule does, and check what the victim does next.
 */
describe("D3 residual: a writer whose lock was broken refuses to publish, and says so", () => {
  it("does not overwrite the document that the breaking writer published, and reports FAILURE", async () => {
    const file = await scratchFile("lock-steal.json");
    await writeFile(file, "THE DOCUMENT ANOTHER WRITER PUBLISHED\n", "utf8");

    const victim = writeFileExclusively(file, async () => {
      // Simulate the staleness rule firing against a stopped holder: another writer removes our lock and
      // creates its own. Pre-fix, the victim's `rename(lockPath, file)` then moved THAT file over the
      // document — an empty lock, so the store became 0 bytes and unparseable.
      await rm(`${file}.lock`, { force: true });
      await writeFile(`${file}.lock`, "", "utf8");
      return "BYTES THE VICTIM WANTED TO PUBLISH\n";
    });

    await expect(victim).rejects.toThrow(MemoryFileLockError);
    await expect(victim).rejects.toThrow(/refusing to publish/);
    expect(await readFile(file, "utf8")).toBe("THE DOCUMENT ANOTHER WRITER PUBLISHED\n");
    // The victim must not remove the breaker's lock on its way out; that lock is not ours to release.
    expect((await stat(`${file}.lock`)).size).toBe(0);
    await rm(`${file}.lock`, { force: true });
  });

  it("leaves no publication temp file behind when it refuses", async () => {
    const file = await scratchFile("lock-steal-tmp.json");
    await writeFile(file, "original\n", "utf8");
    await expect(
      writeFileExclusively(file, async () => {
        await rm(`${file}.lock`, { force: true });
        await writeFile(`${file}.lock`, "", "utf8");
        return "replacement\n";
      })
    ).rejects.toThrow(MemoryFileLockError);
    await rm(`${file}.lock`, { force: true });
    const { readdir } = await import("node:fs/promises");
    const leftovers = (await readdir(path.dirname(file))).filter((entry) => entry.endsWith(".tmp"));
    expect(leftovers).toEqual([]);
  });
});

/**
 * D3 RESIDUAL — insert-only merge. Measured at `60b6b715`:
 *
 *   A after supersession   : omegaTemporal = {"validFrom":…,"validTo":"2026-07-01T00:00:00.000Z",…}
 *   A after unrelated write: omegaTemporal = null
 *   A VERDICT: supersession REVERTED — the invalidated fact is valid again
 *   B after edit           : content="v2: terse, always cites sources" version=2
 *   B after unrelated write: content="v1: terse" version=1
 */
describe("D3 residual: an unrelated later write cannot revert a decision it never saw", () => {
  it("adopts a NEWER version of a record it already holds, not just ids it has never seen", async () => {
    const file = await scratchFile("update-merge.json");
    const decider = new FileMemoryStore(file);
    const fact = await decider.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "The retention window is 30 days.",
      tags: ["policy"],
      importance: 0.8
    });

    // A stale writer that loaded BEFORE the decision. It holds the old copy of `fact`.
    const stale = new FileMemoryStore(file);
    await stale.list("workspace");

    // The decision lands: the fact is INVALIDATED by a supersession. `applyTemporalEnvelope` is the
    // store's one in-place record write, and it is exactly what the insert-only merge could not adopt.
    // STRENGTHENED 2026-07-28. This used to pass a hand-built object literal, which the temporal write
    // path accepted verbatim — and the RECALL path then rejected on every read, throwing
    // MTEMP_INVALID_ENVELOPE for every tenant of that store. (The insert-only merge had been hiding it:
    // the bad envelope was reverted by the next unrelated write before anyone read it.) The envelope is
    // now validated on write with the read path's own validator, so this fixture goes through the real
    // constructor and the test exercises the shape a supersession actually produces.
    await decider.applyTemporalEnvelope(
      fact.id,
      createBitemporalEnvelope({
        validFrom: "2026-01-01T00:00:00.000Z",
        validTo: "2026-07-01T00:00:00.000Z",
        recordedAt: "2026-01-01T00:00:00.000Z",
        coverage: "asserted"
      })
    );

    // One unrelated later write from the stale instance.
    await stale.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "an unrelated later note",
      tags: [],
      importance: 0.3
    });

    const fresh = new FileMemoryStore(file);
    const reloaded = (await fresh.list("workspace")).find((record) => record.id === fact.id);
    // Pre-fix: `omegaTemporal = null` — the supersession REVERTED and the invalidated fact was valid again.
    expect((reloaded?.metadata?.omegaTemporal as { validTo?: string } | undefined)?.validTo).toBe(
      "2026-07-01T00:00:00.000Z"
    );
    // And the unrelated note survived too: adopting newer versions must not become last-writer-wins.
    expect((await fresh.list("workspace")).map((record) => record.content)).toContain("an unrelated later note");
  });

  it("adopts a newer BLOCK too, so a core-memory edit is not reverted", async () => {
    const file = await scratchFile("update-merge-block.json");
    const editor = new FileMemoryStore(file);
    const block = await editor.createBlock({ label: "persona", content: "v1: terse", scope: "workspace" });

    const stale = new FileMemoryStore(file);
    await stale.listBlocks();

    await editor.updateBlock(block.id, { content: "v2: terse, always cites sources" });
    await stale.put({ scope: "global", content: "an unrelated later note", tags: [], importance: 0.3 });

    const fresh = new FileMemoryStore(file);
    const reloaded = (await fresh.listBlocks()).find((entry) => entry.id === block.id);
    expect(reloaded?.content).toBe("v2: terse, always cites sources");
    expect(reloaded?.version).toBe(2);
  });

  it("keeps a deletion deleted: a merge must not resurrect what an instance deliberately forgot", async () => {
    const file = await scratchFile("update-merge-delete.json");
    const owner = new FileMemoryStore(file);
    const doomed = await owner.put({ scope: "global", content: "forget me", tags: [], importance: 0.5 });
    const stale = new FileMemoryStore(file);
    await stale.list("global");
    await owner.delete(doomed.id);
    await stale.put({ scope: "global", content: "an unrelated later note", tags: [], importance: 0.3 });
    const fresh = new FileMemoryStore(file);
    expect((await fresh.list("global")).map((record) => record.content)).not.toContain("forget me");
  });
});

/**
 * D2 CLASS, IN THE TEMPORAL MACHINERY — found 2026-07-28 while verifying the merge repair above, and
 * strictly worse than D2 itself.
 *
 * `applyTemporalEnvelope` wrote the caller's envelope VERBATIM. The recall path validates the envelope on
 * every read and THROWS when it cannot be evaluated. So an envelope the writer accepted and the reader
 * refuses did not lose ONE record — it made the WHOLE STORE unreadable, for every tenant, permanently.
 * Driven at `60b6b715` + the merge repair:
 *
 *   applyTemporalEnvelope({validFrom, validTo, recordedAt})  -> RESOLVED, persisted
 *   every later search()                                     -> THREW MTEMP_INVALID_ENVELOPE
 *
 * The insert-only merge had been hiding it: the bad envelope was reverted by the next unrelated write
 * before anyone read it. Fixing the merge exposed it. The write now runs the read path's own validator.
 */
describe("D2 class: the temporal write applies the temporal read's predicate", () => {
  it("REFUSES an envelope the recall path would throw on, instead of poisoning the store", async () => {
    const file = await scratchFile("temporal-guard.json");
    const store = new FileMemoryStore(file);
    const fact = await store.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "The retention window is 30 days.",
      tags: ["policy"],
      importance: 0.8
    });

    await expect(
      store.applyTemporalEnvelope(fact.id, {
        // No `protocol`, which is what `readBitemporalEnvelope` refuses first.
        validFrom: "2026-01-01T00:00:00.000Z",
        validTo: "2026-07-01T00:00:00.000Z",
        recordedAt: "2026-01-01T00:00:00.000Z"
      } as unknown as Parameters<FileMemoryStore["applyTemporalEnvelope"]>[1])
    ).rejects.toThrow(/omega-memory-temporal\/v1/);

    // The store is still readable — by this instance AND by a fresh one. Pre-fix, both threw.
    expect(await store.search({ text: "retention window", scopes: ["workspace"], workspaceId: "ws" })).toHaveLength(1);
    const fresh = new FileMemoryStore(file);
    expect(await fresh.search({ text: "retention window", scopes: ["workspace"], workspaceId: "ws" })).toHaveLength(1);
    // And nothing was written: the record carries no envelope at all.
    expect((await fresh.list("workspace")).find((record) => record.id === fact.id)?.metadata?.omegaTemporal).toBeUndefined();
  });

  it("still accepts a properly constructed envelope, so the feature is not merely disabled", async () => {
    const file = await scratchFile("temporal-guard-ok.json");
    const store = new FileMemoryStore(file);
    const fact = await store.put({
      scope: "workspace",
      workspaceId: "ws",
      content: "The retention window is 30 days.",
      tags: ["policy"],
      importance: 0.8
    });
    await store.applyTemporalEnvelope(
      fact.id,
      createBitemporalEnvelope({
        validFrom: "2026-01-01T00:00:00.000Z",
        validTo: "2026-07-01T00:00:00.000Z",
        recordedAt: "2026-01-01T00:00:00.000Z",
        coverage: "asserted"
      })
    );
    const fresh = new FileMemoryStore(file);
    // Out of view NOW (its validity closed), still reachable by valid-time replay INSIDE the interval —
    // which is the whole point of keeping the two axes apart.
    expect(await fresh.search({ text: "retention window", scopes: ["workspace"], workspaceId: "ws" })).toHaveLength(0);
    expect(
      await fresh.search({
        text: "retention window",
        scopes: ["workspace"],
        workspaceId: "ws",
        asOf: { validTime: "2026-03-01T00:00:00.000Z", transactionTime: "2026-07-28T00:00:00.000Z" }
      })
    ).toHaveLength(1);
  });
});

/**
 * D4 RESIDUAL — the dedupe is a read-then-write. Measured at `60b6b715`:
 *
 *   30 CONCURRENT identical failures -> 15 copies on disk (want 1) | occurrences [2 x15] (want [30])
 *   12 fire-and-forget retries, 1 ms apart -> 5 copies on disk (want 1), occurrences [2, 3, 2, 2, 3]
 */
describe("D4 residual: concurrent identical failures still make exactly one record", () => {
  it("keeps 30 CONCURRENT writes at one record with the true occurrence count", async () => {
    const store = new FileMemoryStore(await scratchFile("lesson-concurrent.json"));
    const content = "AVOID: command `file_list /` FAILED with error `permission denied` — try an alternative.";
    const results = await Promise.all(
      Array.from({ length: 30 }, async () => await recordOperationalLesson(store, { agentId: "agent-a", content, tags: ["failure"], importance: 0.9 }))
    );
    const stored = await store.search({ scopes: ["agent"], agentId: "agent-a", text: "file_list", limit: 100 });
    expect(stored).toHaveLength(1);
    expect(stored[0]?.record.metadata?.operationalLessonOccurrences).toBe(30);
    expect(results.filter((result) => result.outcome === "stored")).toHaveLength(1);
    expect(results.filter((result) => result.outcome === "refreshed")).toHaveLength(29);
  }, 30_000); // 30 writes serialized by the file lock, each fsyncing the file and its directory: slow under a loaded host.

  it("keeps two DIFFERENT failures separate while serializing each", async () => {
    const store = new FileMemoryStore(await scratchFile("lesson-two.json"));
    await Promise.all([
      ...Array.from({ length: 8 }, async () =>
        await recordOperationalLesson(store, {
          agentId: "agent-a",
          content: "AVOID: `alpha` FAILED",
          tags: ["failure"],
          importance: 0.9
        })
      ),
      ...Array.from({ length: 8 }, async () =>
        await recordOperationalLesson(store, {
          agentId: "agent-a",
          content: "AVOID: `bravo` FAILED",
          tags: ["failure"],
          importance: 0.9
        })
      )
    ]);
    const stored = await store.search({ scopes: ["agent"], agentId: "agent-a", text: "AVOID", limit: 100 });
    expect(stored).toHaveLength(2);
    expect(stored.map((hit) => hit.record.metadata?.operationalLessonOccurrences).sort()).toEqual([8, 8]);
  });
});
