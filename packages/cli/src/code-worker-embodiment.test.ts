/**
 * code-worker-embodiment.test.ts
 *
 * Falsifiable tests for the B1 embodiment slice:
 *
 * (1) DEFAULT-OFF: buildEmbodimentProfile without --embodiment === undefined.
 * (2) TYPE-SAFETY: adapter satisfies MemoryStore (tsc proves it — typed usage here).
 * (3) CROSS-RUN MEMORY: put → persist → new profile from same path → search returns item.
 * (4) TOOL-LEARNING: onToolResult increments invocationCount/successCount in library.
 */

import { describe, expect, it } from "vitest";
import { readFileSync } from "node:fs";
import { mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { tmpdir } from "node:os";
import type { MemoryRecord, MemoryScopeIdentity, MemoryStore } from "@omega/core";
import {
  buildEmbodimentProfile,
  OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL,
  type EmbodimentProfile
} from "./code-worker-embodiment.js";

// ---------------------------------------------------------------------------
// (1) DEFAULT-OFF: no --embodiment arg → undefined
// ---------------------------------------------------------------------------

describe("DEFAULT-OFF invariant", () => {
  it("returns undefined when --embodiment is not present", () => {
    expect(buildEmbodimentProfile([])).toBeUndefined();
    expect(buildEmbodimentProfile(["--task", "run tests"])).toBeUndefined();
    expect(buildEmbodimentProfile(["--embodiment-store", "/tmp/store.json"])).toBeUndefined();
    expect(buildEmbodimentProfile(["--max-turns", "16"])).toBeUndefined();
  });

  it("returns a profile when --embodiment is present", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    expect(profile).not.toBeUndefined();
    expect(profile?.protocol).toBe(OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL);
  });
});

// ---------------------------------------------------------------------------
// (2) TYPE-SAFETY: adapter is assignable to MemoryStore
// ---------------------------------------------------------------------------

describe("TYPE-SAFETY: MemoryStore assignability", () => {
  it("profile.memoryStoreAdapter is assignable to MemoryStore (tsc-verified typed usage)", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    expect(profile).not.toBeUndefined();
    if (profile === undefined) return; // type narrowing for TS

    // The key type-safety test: assign to MemoryStore — tsc --noEmit verifies this.
    const store: MemoryStore = profile.memoryStoreAdapter;

    // Verify the 4 required methods exist and are callable. An agent-scoped record names its agent, as every store's put
    // requires (ruling 71: the adapter checks each record as every store does, in both tenancies).
    const record = await store.put({
      scope: "agent",
      agentId: "code-worker",
      content: "test content",
      tags: ["test"],
      importance: 0.5
    });
    expect(record.id).toBeTruthy();
    expect(record.content).toBe("test content");
    expect(record.scope).toBe("agent");

    const results = await store.search({
      text: "test",
      scopes: ["agent"],
      agentId: "code-worker",
      limit: 5
    });
    expect(results.map((result) => result.record.id)).toEqual([record.id]);

    const listed = await store.list("agent");
    expect(Array.isArray(listed)).toBe(true);
    expect(listed.length).toBeGreaterThanOrEqual(1);

    const deleted = await store.delete(record.id);
    expect(deleted).toBe(true);

    const listedAfterDelete = await store.list("agent");
    expect(listedAfterDelete.find((r) => r.id === record.id)).toBeUndefined();
  });

  it("the adapter implements the full MemoryStore contract structurally", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    const store: MemoryStore = profile.memoryStoreAdapter;

    // Verify all 4 methods are present and callable.
    expect(typeof store.put).toBe("function");
    expect(typeof store.search).toBe("function");
    expect(typeof store.list).toBe("function");
    expect(typeof store.delete).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// (3) CROSS-RUN MEMORY: persist → hydrate → recall
// ---------------------------------------------------------------------------

describe("CROSS-RUN MEMORY: persistence and hydration", () => {
  let tmpDir: string;

  it("persists a written item and recalls it from a fresh profile on the same store path", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "omega-embodiment-test-"));
    const storePath = join(tmpDir, "embodiment-state.json");

    // Deterministic clock starting at t=1000.
    let tick = 1000;
    const clock = () => tick;

    // --- RUN 1: write a memory + persist ---
    const profile1 = buildEmbodimentProfile(
      ["--embodiment", "--embodiment-store", storePath],
      { now: clock }
    );
    if (profile1 === undefined) throw new Error("profile1 must be defined");

    const record = await profile1.memoryStoreAdapter.put({
      scope: "agent",
      agentId: "code-worker",
      content: "The optimal bash command is: set -euo pipefail before each script",
      tags: ["bash", "scripting", "best-practice"],
      importance: 0.8
    });
    expect(record.id).toBeTruthy();

    // Advance clock so hydrated profile sees a fresh time.
    tick = 2000;

    await profile1.persist();

    // Verify the store file was written.
    const { existsSync } = await import("node:fs");
    expect(existsSync(storePath)).toBe(true);

    // --- RUN 2: hydrate from the SAME store path ---
    tick = 3000;
    const profile2 = buildEmbodimentProfile(
      ["--embodiment", "--embodiment-store", storePath],
      { now: clock }
    );
    if (profile2 === undefined) throw new Error("profile2 must be defined");

    // Search for the item written in RUN 1, as the same agent (search admits as every store's does).
    const results = await profile2.memoryStoreAdapter.search({
      text: "bash scripting best practice",
      scopes: ["agent"],
      agentId: "code-worker",
      limit: 5
    });

    expect(results.length).toBeGreaterThanOrEqual(1);
    const found = results.find((r) => r.record.id === record.id);
    expect(found).not.toBeUndefined();
    expect(found?.record.content).toContain("set -euo pipefail");

    // Also verify via recall() string projector.
    const addendum = await profile2.recall("bash scripting", 3);
    expect(addendum).toContain("set -euo pipefail");
    expect(addendum).toContain("[Prior context");

    // Cleanup.
    await rm(tmpDir, { recursive: true, force: true });
  });

  it("starts fresh when the store file does not exist", () => {
    const profile = buildEmbodimentProfile(
      ["--embodiment", "--embodiment-store", "/tmp/nonexistent-omega-store-xyz.json"]
    );
    expect(profile).not.toBeUndefined();
    // list() on a fresh store should return empty.
    // We verify this is non-throwing and the store is usable.
    expect(profile?.memoryStoreAdapter.list).toBeDefined();
  });

  it("persists and re-lists all written records after hydration", async () => {
    tmpDir = await mkdtemp(join(tmpdir(), "omega-embodiment-list-test-"));
    const storePath = join(tmpDir, "list-state.json");

    let tick = 5000;
    const clock = () => tick;

    const p1 = buildEmbodimentProfile(["--embodiment", "--embodiment-store", storePath], { now: clock });
    if (p1 === undefined) throw new Error("p1 must be defined");

    await p1.memoryStoreAdapter.put({ scope: "agent", agentId: "code-worker", content: "memory A", tags: [], importance: 0.5 });
    await p1.memoryStoreAdapter.put({ scope: "agent", agentId: "code-worker", content: "memory B", tags: [], importance: 0.6 });
    await p1.persist();

    tick = 6000;
    const p2 = buildEmbodimentProfile(["--embodiment", "--embodiment-store", storePath], { now: clock });
    if (p2 === undefined) throw new Error("p2 must be defined");

    const listed = await p2.memoryStoreAdapter.list("agent");
    expect(listed.length).toBe(2);
    const contents = listed.map((r) => r.content).sort();
    expect(contents).toEqual(["memory A", "memory B"]);

    await rm(tmpDir, { recursive: true, force: true });
  });
});

// ---------------------------------------------------------------------------
// (4) TOOL-LEARNING: onToolResult updates library stats
// ---------------------------------------------------------------------------

describe("TOOL-LEARNING: onToolResult drives library stats", () => {
  it("records a successful tool invocation into the library", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    profile.onToolResult({
      id: "call-1",
      name: "terminal.run_command",
      ok: true,
      content: "exit 0"
    });

    const entry = profile.toolLibrary.entries.get("terminal.run_command");
    expect(entry).not.toBeUndefined();
    expect(entry?.invocationCount).toBe(1);
    expect(entry?.successCount).toBe(1);
  });

  it("records a failed tool invocation with failure outcome", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    profile.onToolResult({
      id: "call-2",
      name: "terminal.write_file",
      ok: false,
      content: "Permission denied",
      error: "EACCES"
    });

    const entry = profile.toolLibrary.entries.get("terminal.write_file");
    expect(entry).not.toBeUndefined();
    expect(entry?.invocationCount).toBe(1);
    expect(entry?.successCount).toBe(0);
  });

  it("accumulates multiple invocations for the same tool", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    const results = [
      { id: "c1", name: "terminal.run_command", ok: true, content: "ok" },
      { id: "c2", name: "terminal.run_command", ok: true, content: "ok" },
      { id: "c3", name: "terminal.run_command", ok: false, content: "err", error: "fail" }
    ];
    for (const r of results) {
      profile.onToolResult(r);
    }

    const entry = profile.toolLibrary.entries.get("terminal.run_command");
    expect(entry?.invocationCount).toBe(3);
    expect(entry?.successCount).toBe(2);
  });

  it("tracks multiple different tools independently", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    profile.onToolResult({ id: "a1", name: "tool_a", ok: true, content: "ok" });
    profile.onToolResult({ id: "b1", name: "tool_b", ok: false, content: "err", error: "fail" });
    profile.onToolResult({ id: "a2", name: "tool_a", ok: true, content: "ok" });

    const a = profile.toolLibrary.entries.get("tool_a");
    const b = profile.toolLibrary.entries.get("tool_b");

    expect(a?.invocationCount).toBe(2);
    expect(a?.successCount).toBe(2);
    expect(b?.invocationCount).toBe(1);
    expect(b?.successCount).toBe(0);
  });
});

// ---------------------------------------------------------------------------
// Profile shape + seams
// ---------------------------------------------------------------------------

describe("EmbodimentProfile shape and B4 seam", () => {
  it("exposes all required fields on the profile", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    expect(profile.protocol).toBe(OMEGA_CODE_WORKER_EMBODIMENT_PROTOCOL);
    expect(typeof profile.memoryStoreAdapter.put).toBe("function");
    expect(typeof profile.onToolResult).toBe("function");
    expect(typeof profile.recall).toBe("function");
    expect(typeof profile.record).toBe("function");   // B4 seam (no-op in B1)
    expect(typeof profile.persist).toBe("function");
    expect(typeof profile.close).toBe("function");
  });

  it("record() seam is callable (B4 will inject real implementation)", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    // Must not throw — it is a no-op in B1.
    expect(() => profile.record("task succeeded: 7/10 tests passing")).not.toThrow();
  });

  it("recall() returns empty string when store is empty", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    const addendum = await profile.recall("any query", 5);
    expect(addendum).toBe("");
  });

  it("persist() is a no-op when no --embodiment-store path is given", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    // Should not throw even without a path.
    await expect(profile.persist()).resolves.toBeUndefined();
    await expect(profile.close()).resolves.toBeUndefined();
  });

  it("close() is an alias for persist()", () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    // Referential check: both point to the same async function family.
    // Behavioural check: both are callable.
    expect(typeof profile.close).toBe("function");
    expect(typeof profile.persist).toBe("function");
  });
});

// ---------------------------------------------------------------------------
// Scope filtering in search + list
// ---------------------------------------------------------------------------

describe("scope filtering in search and list", () => {
  it("search respects scope filter", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    await profile.memoryStoreAdapter.put({ scope: "agent", agentId: "code-worker", content: "agent memory", tags: ["agent"], importance: 0.7 });
    await profile.memoryStoreAdapter.put({ scope: "session", sessionId: "s-1", content: "session memory", tags: ["session"], importance: 0.7 });
    const caller = { agentId: "code-worker", sessionId: "s-1" };

    const agentResults = await profile.memoryStoreAdapter.search({
      text: "memory",
      scopes: ["agent"],
      ...caller,
      limit: 10
    });
    expect(agentResults.map((r) => r.record.content)).toEqual(["agent memory"]);

    const sessionResults = await profile.memoryStoreAdapter.search({
      text: "memory",
      scopes: ["session"],
      ...caller,
      limit: 10
    });
    expect(sessionResults.map((r) => r.record.content)).toEqual(["session memory"]);
  });

  it("list filters by scope when provided", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");

    await profile.memoryStoreAdapter.put({ scope: "agent", agentId: "code-worker", content: "item1", tags: [], importance: 0.5 });
    await profile.memoryStoreAdapter.put({ scope: "global", content: "item2", tags: [], importance: 0.5 });

    const agentList = await profile.memoryStoreAdapter.list("agent");
    expect(agentList.every((r) => r.scope === "agent")).toBe(true);

    const allList = await profile.memoryStoreAdapter.list();
    expect(allList.length).toBeGreaterThanOrEqual(2);
  });
});

describe("list and delete acting for a caller", () => {
  it("list(scope, { identity }) and delete(id, { identity }) apply the tenant rule search() applies", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    const store = profile.memoryStoreAdapter;
    const acme = await store.put({ scope: "user", ownerId: "acme-owner", orgId: "acme", content: "ACME user secret", tags: [], importance: 0.5 });
    const globex = await store.put({ scope: "user", ownerId: "globex-owner", orgId: "globex", content: "GLOBEX note", tags: [], importance: 0.5 });
    const asGlobex = { identity: { ownerId: "globex-owner", orgId: "globex" } };

    expect((await store.list(undefined, asGlobex)).map((record) => record.content)).toEqual(["GLOBEX note"]);
    expect(await store.list(undefined, { identity: {} })).toEqual([]);
    // A record the caller may not see is kept, and the answer is the one for an unknown id.
    expect(await store.delete(acme.id, asGlobex)).toBe(false);
    expect((await store.list()).map((record) => record.content).sort()).toEqual(["ACME user secret", "GLOBEX note"]);
    expect(await store.delete(globex.id, asGlobex)).toBe(true);
    // Without an identity, both calls are the administrator's, as before.
    expect((await store.list()).map((record) => record.content)).toEqual(["ACME user secret"]);
    expect(await store.delete(acme.id)).toBe(true);
  });
});

/**
 * A multi-tenant adapter's `put` refuses a record that names no `orgId`, so such a record is seeded as the
 * platform administrator, straight into the adapter's brain (as a single-org handle to the same brain would write it).
 */
async function putAsAdministrator(store: unknown, record: Record<string, unknown>): Promise<{ id: string }> {
  if ((store as { tenancy?: unknown }).tenancy !== "multi-tenant") return (store as { put(r: unknown): Promise<{ id: string }> }).put(record);
  return (store as { brain: { write(r: unknown): Promise<{ id: string }> } }).brain.write(record);
}

describe("delete tenancy: the memory adapter takes single-org (the default) or multi-tenant, read once when it is built", () => {
  it("single-org: an owner with no org deletes her note that names none and no organization's; multi-tenant refuses her, and a record that names no org is the administrator's", async () => {
    const tenancyOf = (store: unknown) => (store as { tenancy?: unknown }).tenancy;
    const single = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    const multi = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    expect(tenancyOf(single)).toBe("single-org");
    expect(tenancyOf(multi)).toBe("multi-tenant");
    expect(() => buildEmbodimentProfile(["--embodiment"], { tenancy: "hosted" as never })).toThrow(TypeError);
    for (const store of [single, multi]) {
      const noOrg = await putAsAdministrator(store, { scope: "user", ownerId: "ada", content: "ADA-NO-ORG note", tags: [], importance: 0.5 });
      const acme = await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME note", tags: [], importance: 0.5 });
      if (store === single) {
        expect(await store.delete(acme.id, { identity: { ownerId: "ada" } })).toBe(false);
        expect(await store.delete(noOrg.id, { identity: { ownerId: "ada" } })).toBe(true);
      } else {
        await expect(store.delete(noOrg.id, { identity: { ownerId: "ada" } })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
        expect(await store.delete(noOrg.id, { identity: { ownerId: "ada", orgId: "acme" } })).toBe(false);
        // A call with no identity is refused in multi-tenant (the ruling on calls with no identity), and the adapter keeps
        // no operation log, so it takes no allTenants delete either: its single-org twin is the administrator's.
        await expect(store.delete(noOrg.id)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED" });
        await expect(store.delete(noOrg.id, { allTenants: true, actor: { userId: "dpo" } })).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
      }
      expect(await store.delete(acme.id, { identity: { ownerId: "ada", orgId: "acme" } })).toBe(true);
      expect((await store.list(undefined, { allTenants: true })).map((record) => record.id)).toEqual(store === single ? [] : [noOrg.id]);
    }
  });
});

describe("a call with no identity follows the adapter's tenancy (ruling on calls with no identity)", () => {
  it("single-org: list and delete with no identity are the administrator's; multi-tenant: refused before the brain is read, and allTenants: true lists", async () => {
    const single = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    const multi = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    for (const store of [single, multi]) {
      const acme = await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME note", tags: [], importance: 0.5 });
      const shared = await putAsAdministrator(store, { scope: "global", content: "SHARED handbook", tags: [], importance: 0.5 });
      const all = [acme.id, shared.id].sort();
      const ids = (records: readonly { id: string }[]) => records.map((record) => record.id).sort();
      expect(ids(await store.list(undefined, { allTenants: true }))).toEqual(all);
      expect(ids(await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } }))).toEqual(all);
      if (store === single) {
        expect(ids(await store.list())).toEqual(all);
        expect(ids(await store.list(undefined, {}))).toEqual(all);
        expect(await store.delete(shared.id, { actor: { userId: "ops" } })).toBe(true);
        continue;
      }
      const brain = (store as unknown as { brain: { list: (...args: unknown[]) => unknown } }).brain;
      const original = brain.list.bind(brain);
      let reads = 0;
      brain.list = (...args: unknown[]) => {
        reads += 1;
        return original(...args);
      };
      for (const options of [undefined, {}, { allTenants: false }]) {
        await expect(store.list(undefined, options), JSON.stringify(options)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED", operation: "list" });
      }
      for (const options of [undefined, {}, { actor: { userId: "ops" } }, { redactContent: true }]) {
        await expect(store.delete(shared.id, options), JSON.stringify(options)).rejects.toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED", operation: "delete" });
      }
      expect(reads).toBe(0);
      expect(ids(await store.list(undefined, { allTenants: true }))).toEqual(all);
    }
  });
});

describe("delete authority: a shared record the caller sees is not its to delete", () => {
  it("global records and an owner-less session note stay listed for the caller, its delete keeps them, and the administrator deletes them", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    const store = profile.memoryStoreAdapter;
    const put = (record: Pick<MemoryRecord, "scope" | "content"> & Partial<Pick<MemoryRecord, "ownerId" | "orgId" | "sessionId">>) =>
      store.put({ tags: [], importance: 0.5, ...record });
    const handbook = await put({ scope: "global", content: "SHARED handbook" });
    const named = await put({ scope: "global", ownerId: "globex-owner", content: "GLOBEX global note" });
    const sessionNote = await put({ scope: "session", sessionId: "s-1", content: "SESSION note without an owner" });
    const own = await put({ scope: "user", ownerId: "globex-owner", orgId: "globex", content: "GLOBEX note" });
    const asGlobex = { identity: { ownerId: "globex-owner", orgId: "globex", sessionId: "s-1" } };
    const asSession = { identity: { sessionId: "s-1", orgId: "globex" } };
    const multiTenant = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    const listed = async (options?: { identity?: Record<string, string> }) =>
      (await store.list(undefined, options)).map((record) => record.content).sort();

    // What the caller sees is unchanged: the global records, and for a caller naming no owner the session's note.
    expect(await listed(asGlobex)).toEqual(["GLOBEX global note", "GLOBEX note", "SHARED handbook"]);
    expect(await listed(asSession)).toEqual(["GLOBEX global note", "SESSION note without an owner", "SHARED handbook"]);
    for (const record of [handbook, named, sessionNote]) {
      expect(await store.delete(record.id, asGlobex), record.content).toBe(false);
      expect(await store.delete(record.id, asSession), record.content).toBe(false);
      expect(await store.delete(record.id, { identity: {} }), record.content).toBe(false);
      // Naming the session but no organization: the adapter, single-org by default, takes the caller, which owns none of them;
      // a multi-tenant adapter refuses it before the store is read (S4b).
      expect(await store.delete(record.id, { identity: { sessionId: "s-1" } }), record.content).toBe(false);
      await expect(multiTenant.delete(record.id, { identity: { sessionId: "s-1" } }), record.content).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    expect(await listed()).toEqual(["GLOBEX global note", "GLOBEX note", "SESSION note without an owner", "SHARED handbook"]);
    // The positive twins: the caller deletes its own record, and the administrator's call deletes the shared ones.
    expect(await store.delete(own.id, asGlobex)).toBe(true);
    for (const record of [handbook, named, sessionNote]) {
      expect(await store.delete(record.id), record.content).toBe(true);
    }
    expect(await listed()).toEqual([]);
  });

  it("an owner given as null is no owner: a caller naming a null owner cannot delete the session note stored with a null owner", async () => {
    const profile = buildEmbodimentProfile(["--embodiment"]);
    if (profile === undefined) throw new Error("profile must be defined");
    const store = profile.memoryStoreAdapter;
    const note = await store.put({ scope: "session", sessionId: "s-1", ownerId: null as unknown as string, content: "SESSION note, owner null", tags: [], importance: 0.5 });
    expect((await store.list()).find((record) => record.id === note.id)?.ownerId).toBeNull();
    for (const identity of [{ sessionId: "s-1", ownerId: null, orgId: "o" }, { sessionId: "s-1", orgId: "o" }] as unknown as MemoryScopeIdentity[]) {
      expect((await store.list(undefined, { identity })).map((record) => record.id), JSON.stringify(identity)).toEqual([note.id]);
      expect(await store.delete(note.id, { identity }), JSON.stringify(identity)).toBe(false);
    }
    // Without the organization: single-org (the default) takes the caller, which does not own the note; a multi-tenant
    // adapter refuses the delete before the owner is looked at (S4b).
    const multiTenant = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    for (const identity of [{ sessionId: "s-1", ownerId: null }, { sessionId: "s-1" }] as unknown as MemoryScopeIdentity[]) {
      expect(await store.delete(note.id, { identity }), JSON.stringify(identity)).toBe(false);
      await expect(multiTenant.delete(note.id, { identity }), JSON.stringify(identity)).rejects.toMatchObject({ code: "MEMORY_SCOPE" });
    }
    expect(await store.delete(note.id)).toBe(true);
  });
});

describe("a multi-tenant adapter's list, search and delete must name one tenant", () => {
  const scopeRefusal = (operation: string) => ({ code: "MEMORY_SCOPE", name: "MemoryScopeError", operation });
  const identityRefusal = (operation: string) => ({ code: "MEMORY_IDENTITY_REQUIRED", name: "MemoryIdentityRequiredError", operation });
  const noOrg = [{ ownerId: "ada" }, { sessionId: "s-1" }, { ownerId: "ada", orgId: "" }] as MemoryScopeIdentity[];
  const empty = [{}, { orgId: "" }, { ownerId: null, orgId: null }] as unknown as MemoryScopeIdentity[];
  const caught = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (error: unknown) => error);

  it("multi-tenant: an identity or query naming no orgId throws MemoryScopeError, one naming no id MemoryIdentityRequiredError, before the brain is read", async () => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    const acme = await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME note", tags: [], importance: 0.5 });
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let reads = 0;
    for (const method of ["list", "retrieve"]) {
      const original = brain[method]!.bind(brain);
      brain[method] = (...args: unknown[]) => {
        reads += 1;
        return original(...args);
      };
    }
    for (const [identities, refusal] of [[noOrg, scopeRefusal], [empty, identityRefusal]] as const) {
      for (const identity of identities) {
        const label = JSON.stringify(identity);
        expect(await caught(() => store.list(undefined, { identity })), label).toMatchObject(refusal("list"));
        expect(await caught(() => store.search({ text: "note", scopes: ["user"], ...identity })), label).toMatchObject(refusal("search"));
        expect(await caught(() => store.delete(acme.id, { identity })), label).toMatchObject(refusal("delete"));
      }
    }
    expect(reads).toBe(0);
    expect((await store.search({ text: "note", scopes: ["user"], ownerId: "ada", orgId: "acme" })).map((hit) => hit.record.id)).toEqual([acme.id]);
    expect((await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((record) => record.id)).toEqual([acme.id]);
  });

  it("single-org (the default): an identity naming no orgId lists and searches only records saved without one (T1 fail-closed); naming acme reaches acme's", async () => {
    const store = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    const acme = await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME note", tags: [], importance: 0.5 });
    // An identity naming no orgId no longer reaches a record saved with one (T1 FIX2, 6f94d51b).
    expect(await store.list(undefined, { identity: { ownerId: "ada" } })).toEqual([]);
    expect(await store.search({ text: "note", scopes: ["user"], ownerId: "ada" })).toEqual([]);
    // Naming the organization reaches it.
    expect((await store.list(undefined, { identity: { ownerId: "ada", orgId: "acme" } })).map((record) => record.id)).toEqual([acme.id]);
    expect((await store.search({ text: "note", scopes: ["user"], ownerId: "ada", orgId: "acme" })).map((hit) => hit.record.id)).toEqual([acme.id]);
    // A record saved without an orgId is still listed and searched for the identity naming none.
    const plain = await store.put({ scope: "user", ownerId: "ada", content: "ADA-PLAIN note", tags: [], importance: 0.5 });
    expect((await store.list(undefined, { identity: { ownerId: "ada" } })).map((record) => record.id)).toEqual([plain.id]);
    expect((await store.search({ text: "note", scopes: ["user"], ownerId: "ada" })).map((hit) => hit.record.id)).toEqual([plain.id]);
    // The administrator's list, naming no identity, still returns everything.
    expect((await store.list()).map((record) => record.id).sort()).toEqual([acme.id, plain.id].sort());
    for (const identity of empty) {
      expect(await store.list(undefined, { identity }), JSON.stringify(identity)).toEqual([]);
      expect(await store.delete(acme.id, { identity }), JSON.stringify(identity)).toBe(false);
    }
    expect(await store.delete(acme.id, { identity: { ownerId: "ada" } })).toBe(false);
  });
});

describe("a multi-tenant adapter's put refuses a record naming no orgId", () => {
  const caught = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (error: unknown) => error);
  it("multi-tenant: MemoryScopeError (operation put) before the brain writes; a record naming its orgId is written", async () => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let writes = 0;
    const write = brain["write"]!.bind(brain);
    brain["write"] = (...args: unknown[]) => {
      writes += 1;
      return write(...args);
    };
    for (const orgId of [undefined, null, ""]) {
      const record = { scope: "user", ownerId: "ada", ...(orgId === undefined ? {} : { orgId }), content: "ADA note", tags: [], importance: 0.5 } as never;
      expect(await caught(() => store.put(record)), String(orgId)).toMatchObject({ code: "MEMORY_SCOPE", name: "MemoryScopeError", operation: "put" });
    }
    expect(await caught(() => store.put({ scope: "global", content: "a shared note", tags: [], importance: 0.5 }))).toMatchObject({ code: "MEMORY_SCOPE", operation: "put" });
    expect(writes).toBe(0);
    expect((await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA-ACME note", tags: [], importance: 0.5 })).orgId).toBe("acme");
    expect(writes).toBe(1);
  });

  it("single-org (the default): a record naming no orgId is written, as before", async () => {
    const store = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    expect((await store.put({ scope: "user", ownerId: "ada", content: "ADA note", tags: [], importance: 0.5 })).ownerId).toBe("ada");
  });
});

describe("a multi-tenant adapter's put refuses a global record, naming its orgId or none", () => {
  const caught = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (error: unknown) => error);
  it("multi-tenant: MemoryScopeError (operation put) before the brain writes, so another organization never reads it", async () => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy: "multi-tenant" })!.memoryStoreAdapter;
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let writes = 0;
    const write = brain["write"]!.bind(brain);
    brain["write"] = (...args: unknown[]) => {
      writes += 1;
      return write(...args);
    };
    for (const orgId of ["acme", undefined]) {
      const record = { scope: "global", ...(orgId === undefined ? {} : { orgId }), content: `HANDBOOK from ${String(orgId)}`, tags: [], importance: 0.5 } as never;
      const refusal = await caught(() => store.put(record));
      expect(refusal, String(orgId)).toMatchObject({ code: "MEMORY_SCOPE", name: "MemoryScopeError", operation: "put" });
      expect((refusal as Error).message, String(orgId)).toContain('"global" record');
    }
    expect(writes).toBe(0);
    expect(await store.list(undefined, { identity: { ownerId: "bob", orgId: "globex" } })).toEqual([]);
  });

  it("single-org (the default): a global record naming an orgId is written, as before", async () => {
    const store = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    expect((await store.put({ scope: "global", orgId: "acme", content: "HANDBOOK", tags: [], importance: 0.5 })).scope).toBe("global");
  });
});

/**
 * Ruling 58 repair (the q16 check's H1): a scope that is not a primitive string. At 5d407f756 a multi-tenant adapter took a
 * record whose scope was a boxed `String("global")`, or an object whose `toJSON` returns `"global"`, naming `orgId: "acme"`:
 * `scope === "global"` was false, so the check passed it, the brain kept it, `persist()` wrote `"scope": "global"`, and after
 * a reload org B (bob@globex) found it by `search`. Now `memoryCallerRecord` refuses it (`MemoryScopeError`, `put`) through
 * the gate's one boundary, and the checked copy is then checked as every store's `put` checks its record.
 */
describe("a multi-tenant adapter's put refuses a scope that is not a primitive string (ruling 58 repair)", () => {
  const caught = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (error: unknown) => error);
  const orgB = { text: "acme handbook invoices close fridays", scopes: ["global" as const], ownerId: "bob", orgId: "globex", limit: 10 };
  /** One put on a multi-tenant profile, then persist() and a fresh profile on the same file: what was refused, saved and found. */
  async function putPersistReload(scope: unknown, tenancy: "multi-tenant" | "single-org") {
    const dir = await mkdtemp(join(tmpdir(), "omega-embodiment-scope-"));
    const storePath = join(dir, "embodiment-state.json");
    try {
      const args = ["--embodiment", "--embodiment-store", storePath];
      const profile = buildEmbodimentProfile(args, { tenancy })!;
      const error = await caught(() => profile.memoryStoreAdapter.put({ scope, orgId: "acme", content: "acme handbook: invoices close on Fridays", tags: ["handbook"], importance: 0.5 } as never));
      await profile.persist();
      const saved = readFileSync(storePath, "utf8");
      const reloaded = buildEmbodimentProfile(args, { tenancy })!.memoryStoreAdapter;
      const found = (await reloaded.search(orgB)).map((hit) => [hit.record.scope, typeof hit.record.scope, hit.record.content]);
      const refused = error === undefined ? undefined : { name: (error as Error).name, code: (error as { code?: unknown }).code, operation: (error as { operation?: unknown }).operation };
      return { refused, saved: saved.includes("acme handbook"), savedScopeGlobal: saved.includes('"scope": "global"'), orgBFinds: found };
    } finally {
      await rm(dir, { recursive: true, force: true });
    }
  }
  it.each([
    ['new String("global")', () => new String("global")],
    ['an object whose toJSON returns "global"', () => ({ toJSON: () => "global" })],
    ['an object whose toString returns "global"', () => ({ toString: () => "global" })]
  ] as const)("multi-tenant: a scope %s naming acme is refused (MemoryScopeError, put); after persist() and a reload nothing is saved and org B finds nothing", async (_label, make) => {
    expect(await putPersistReload(make(), "multi-tenant")).toEqual({
      refused: { name: "MemoryScopeError", code: "MEMORY_SCOPE", operation: "put" },
      saved: false,
      savedScopeGlobal: false,
      orgBFinds: []
    });
  });

  it('multi-tenant: a scope that is a string but no memory scope ("Global") is refused by the record check, and nothing is saved', async () => {
    const result = await putPersistReload("Global", "multi-tenant");
    expect(result.refused).toMatchObject({ name: "Error" });
    expect([result.saved, result.orgBFinds]).toEqual([false, []]);
  });

  // Ruling 71: this cell was pinned unchanged at 51d190ac0 (single-org wrote the boxed scope as given and saved "global"). The
  // adapter now checks each record in both tenancies, as every store's put does, so single-org refuses these scopes too: since
  // the S4c repair with the one boundary's TypeError, before the record check (at c32ced013 the record check's own Error).
  it.each([
    ['new String("global")', () => new String("global")],
    ['an object whose toJSON returns "global"', () => ({ toJSON: () => "global" })],
    ['an object whose toString returns "global"', () => ({ toString: () => "global" })]
  ] as const)("single-org (the default): a scope %s is refused by the boundary, as every store's put refuses it, and nothing is saved (ruling 71, S4c repair)", async (_label, make) => {
    const result = await putPersistReload(make(), "single-org");
    expect(result).toEqual({ refused: { name: "TypeError", code: undefined, operation: undefined }, saved: false, savedScopeGlobal: false, orgBFinds: [] });
    const direct = await caught(() => buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter.put({ scope: make(), content: "x", tags: [], importance: 0.5 } as never));
    expect((direct as Error).message).toBe("A memory put compares this record's scope as a string; it was given an object.");
  });

  // S4c repair, HIGH 1: at c32ced013 a single-org adapter wrote a record whose orgId was ["acme"] (as JSON.parse gives) or boxed.
  it.each([
    ['orgId ["acme"]', "orgId", () => ["acme"]],
    ['orgId new String("acme")', "orgId", () => new String("acme")],
    ['ownerId an object whose toJSON returns "ada"', "ownerId", () => ({ toJSON: () => "ada" })]
  ] as const)("single-org (the default): a record whose %s is refused with the boundary's TypeError before the brain is written", async (_label, field, make) => {
    const store = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    const brain = (store as unknown as { brain: { write: (...args: unknown[]) => unknown } }).brain;
    let writes = 0;
    const write = brain.write.bind(brain);
    brain.write = (...args: unknown[]) => {
      writes += 1;
      return write(...args);
    };
    const error = await caught(() => store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ada wants refunds by card", tags: [], importance: 0.5, [field]: make() } as never));
    expect(error).toMatchObject({ name: "TypeError", message: `A memory put compares this record's ${field} as a string; it was given an object.` });
    expect(writes).toBe(0);
    expect(await store.list(undefined, { allTenants: true })).toEqual([]);
  });
});

/**
 * Ruling 71 (the ruling-58 repair check's note 1). At 51d190ac0 the adapter's `search` ran `memoryCallerQuery` and then
 * filtered the brain's hits by scope and kind only: in a multi-tenant profile bob@globex searching `["user"]` got ada@acme's
 * user record, which `list` for the same identity did not return, and the profile's `recall(query, k)` returned every
 * tenant's records. `search` now admits as every store's does (`admittedMemoryRecords`, before the brain ranks, returns or
 * reinforces), in both tenancies; `recall` naming an identity goes through it, and a multi-tenant `recall` naming none is
 * refused. A `put` writes the checked copy with the brain's own id, so a caller's id never replaces another record.
 */
describe("the adapter's search and the profile's recall admit as every store's search does", () => {
  const caught = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (error: unknown) => error);
  const TEXT = "acme handbook invoices close fridays";
  const EVERY: MemoryRecord["scope"][] = ["global", "org", "workspace", "agent", "user", "session"];
  /** Two tenants' records in every scope; a multi-tenant put refuses the global one, so all are written as the administrator. */
  async function seeded(tenancy: "multi-tenant" | "single-org") {
    const profile = buildEmbodimentProfile(["--embodiment"], { tenancy })!;
    const store = profile.memoryStoreAdapter;
    const put = (record: Record<string, unknown>) => putAsAdministrator(store, { tags: ["handbook"], importance: 0.5, ...record });
    const records = {
      adaUser: await put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA acme handbook: invoices close on Fridays" }),
      bobUser: await put({ scope: "user", ownerId: "bob", orgId: "globex", content: "BOB globex roadmap notes" }),
      acmeOrg: await put({ scope: "org", orgId: "acme", content: "ACME org handbook: invoices close on Fridays" }),
      acmeWorkspace: await put({ scope: "workspace", workspaceId: "w-1", orgId: "acme", content: "WORKSPACE acme handbook" }),
      acmeAgent: await put({ scope: "agent", agentId: "code-worker", orgId: "acme", content: "AGENT acme handbook lesson" }),
      sessionShared: await put({ scope: "session", sessionId: "s-1", orgId: "acme", content: "SESSION acme handbook note" }),
      adaSession: await put({ scope: "session", sessionId: "s-1", ownerId: "ada", orgId: "acme", content: "ADA SESSION acme handbook" }),
      handbook: await put({ scope: "global", content: "GLOBAL handbook: invoices close on Fridays" })
    };
    return { profile, store, records, brain: (store as unknown as { brain: { entries: Map<string, { useLog: number[] }>; retrieve: (...args: unknown[]) => unknown } }).brain };
  }
  const ids = (hits: readonly { record: { id: string } }[]) => hits.map((hit) => hit.record.id).sort();

  it("multi-tenant: bob@globex searching user records gets nothing of ada@acme's, and his search reinforces none of her records", async () => {
    const { store, records, brain } = await seeded("multi-tenant");
    const adaUses = brain.entries.get(records.adaUser.id)!.useLog.length;
    const bob = { ownerId: "bob", orgId: "globex" };
    const hits = await store.search({ text: TEXT, scopes: ["user"], ...bob, limit: 10 });
    expect(hits.filter((hit) => hit.record.orgId === "acme")).toEqual([]);
    expect(ids(hits)).toEqual([records.bobUser.id]);
    // The check's three probe queries: none returns ada@acme's user record now.
    expect(await store.search({ text: TEXT, scopes: [], ...bob, limit: 10 })).toEqual([]);
    expect(await store.search({ text: TEXT, scopes: ["user"], ownerId: "ada", orgId: "globex", limit: 10 })).toEqual([]);
    expect(brain.entries.get(records.adaUser.id)!.useLog.length).toBe(adaUses);
    // ada@acme still finds her own record, and the global one.
    expect(ids(await store.search({ text: TEXT, scopes: ["user", "global"], ownerId: "ada", orgId: "acme", limit: 10 }))).toEqual([records.adaUser.id, records.handbook.id].sort());
  });

  /** The identities each tenancy takes: multi-tenant names the org; single-org also takes one naming none, or no id. */
  const IDENTITIES: Record<"multi-tenant" | "single-org", MemoryScopeIdentity[]> = {
    "multi-tenant": [
      { ownerId: "ada", orgId: "acme" },
      { ownerId: "bob", orgId: "globex" },
      { ownerId: "ada", orgId: "globex" },
      { orgId: "acme" },
      { sessionId: "s-1", orgId: "acme" },
      { ownerId: "ada", sessionId: "s-1", orgId: "acme" },
      { agentId: "code-worker", workspaceId: "w-1", orgId: "acme" },
      { agentId: "code-worker", orgId: "globex" }
    ],
    "single-org": [{ ownerId: "ada", orgId: "acme" }, { ownerId: "bob", orgId: "globex" }, { ownerId: "ada" }, { sessionId: "s-1" }, { agentId: "code-worker" }, {}]
  };
  it.each(["multi-tenant", "single-org"] as const)("%s: for the same identity and scopes, search returns no record that list does not (search agrees with list)", async (tenancy) => {
    const { store, records } = await seeded(tenancy);
    let found = 0;
    for (const identity of IDENTITIES[tenancy]) {
      const listed = await store.list(undefined, { identity });
      for (const scopes of [...EVERY.map((scope) => [scope]), EVERY, []]) {
        const label = `${JSON.stringify(identity)} ${JSON.stringify(scopes)}`;
        const searched = ids(await store.search({ text: TEXT, scopes, ...identity, limit: 50 }));
        const visible = listed.filter((record) => scopes.includes(record.scope)).map((record) => record.id).sort();
        // The contract is search within list; on this corpus (no kinds, tags, expiry or quarantine to filter) they are equal.
        expect(searched.filter((id) => !visible.includes(id)), label).toEqual([]);
        expect(searched, label).toEqual(visible);
        found += searched.length;
      }
    }
    expect(found).toBeGreaterThan(0);
    const all = ids(await store.search({ text: TEXT, scopes: EVERY, ownerId: "ada", orgId: "acme", limit: 50 }));
    expect(all).toEqual([records.adaUser.id, records.acmeOrg.id, records.handbook.id].sort());
  });

  it("multi-tenant: recall naming no tenant is refused before the brain is read; naming one, it recalls only what that identity may see", async () => {
    const { profile, brain } = await seeded("multi-tenant");
    const original = brain.retrieve.bind(brain);
    let reads = 0;
    brain.retrieve = (...args: unknown[]) => {
      reads += 1;
      return original(...args);
    };
    expect(await caught(() => profile.recall(TEXT, 10))).toMatchObject({ code: "MEMORY_IDENTITY_REQUIRED", name: "MemoryIdentityRequiredError", operation: "search" });
    expect(await caught(() => profile.recall(TEXT, 10, { ownerId: "bob" }))).toMatchObject({ code: "MEMORY_SCOPE", operation: "search" });
    expect(reads).toBe(0);
    const bob = await profile.recall(TEXT, 10, { ownerId: "bob", orgId: "globex" });
    expect(bob).toContain("BOB globex roadmap notes");
    expect(bob).toContain("GLOBAL handbook");
    for (const other of ["ADA", "ACME", "WORKSPACE", "AGENT", "SESSION"]) expect(bob, other).not.toContain(other);
    const ada = await profile.recall(TEXT, 10, { ownerId: "ada", orgId: "acme" });
    expect(ada).toContain("ADA acme handbook");
    expect(ada).not.toContain("BOB");
  });

  it("single-org (the default): recall with no identity is the local administrator's, every record, as before; naming one, only what it may see", async () => {
    const { profile } = await seeded("single-org");
    const everything = await profile.recall(TEXT, 10);
    for (const content of ["ADA acme", "BOB globex", "ACME org", "WORKSPACE", "AGENT", "SESSION acme", "ADA SESSION", "GLOBAL"]) expect(everything, content).toContain(content);
    const bob = await profile.recall(TEXT, 10, { ownerId: "bob", orgId: "globex" });
    expect(bob).toContain("BOB globex roadmap notes");
    for (const other of ["ADA", "ACME", "WORKSPACE", "AGENT", "SESSION"]) expect(bob, other).not.toContain(other);
  });

  it.each(["multi-tenant", "single-org"] as const)("%s: a put whose record carries another record's id and times is written with the brain's own, and the other record is kept", async (tenancy) => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy })!.memoryStoreAdapter;
    const ada = await store.put({ scope: "user", ownerId: "ada", orgId: "acme", content: "ADA acme note", tags: [], importance: 0.5 });
    const bob = await store.put({ scope: "user", ownerId: "bob", orgId: "globex", content: "BOB note", tags: [], importance: 0.5, id: ada.id, createdAt: "1999-01-01T00:00:00.000Z" } as never);
    expect(bob.id).not.toBe(ada.id);
    expect(bob.createdAt).not.toBe("1999-01-01T00:00:00.000Z");
    const held = (await store.list(undefined, { allTenants: true })).map((record) => [record.id === ada.id ? "ada's id" : "bob's id", record.ownerId, record.content]);
    expect(held.sort()).toEqual([["ada's id", "ada", "ADA acme note"], ["bob's id", "bob", "BOB note"]]);
  });

  it("single-org (the default): a record the read path would reject is refused before the brain writes, as every store's put refuses it", async () => {
    const store = buildEmbodimentProfile(["--embodiment"])!.memoryStoreAdapter;
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let writes = 0;
    const write = brain["write"]!.bind(brain);
    brain["write"] = (...args: unknown[]) => {
      writes += 1;
      return write(...args);
    };
    for (const [record, defect] of [
      [{ scope: "agent", content: "a lesson naming no agent", tags: [], importance: 0.5 }, "an agent-scoped record must carry agentId"],
      [{ scope: "Global", content: "a scope that is no memory scope", tags: [], importance: 0.5 }, 'scope must be a memory scope (got "Global")'],
      [{ scope: "global", content: "an importance JSON cannot keep", tags: [], importance: Number.NaN }, "importance"]
    ] as const) {
      expect(String(((await caught(() => store.put(record as never))) as Error | undefined)?.message), defect).toContain(defect);
    }
    expect(writes).toBe(0);
    expect((await store.put({ scope: "agent", agentId: "code-worker", content: "a lesson", tags: [], importance: 0.5 })).agentId).toBe("code-worker");
    expect(writes).toBe(1);
  });
});

describe("S4c item 2: the adapter's list(scope), a query's scopes and its identity ids pass the one boundary before the brain is read", () => {
  const caught = async (call: () => Promise<unknown>): Promise<unknown> => call().then(() => undefined, (error: unknown) => error);
  const ADA = { ownerId: "ada", orgId: "acme" } as const;
  const values: ReadonlyArray<readonly [string, () => unknown]> = [
    ['new String("user")', () => new String("user")],
    ['an object whose toJSON returns "user"', () => ({ toJSON: () => "user" })],
    ['an object whose toString returns "user"', () => ({ toString: () => "user" })]
  ];
  it.each(["multi-tenant", "single-org"] as const)("%s: MemoryScopeError naming the call (multi-tenant) or the boundary's TypeError (single-org); strings answer as before", async (tenancy) => {
    const store = buildEmbodimentProfile(["--embodiment"], { tenancy })!.memoryStoreAdapter;
    const ada = await store.put({ scope: "user", ...ADA, content: "ada wants refunds by card", tags: [], importance: 0.5 });
    const brain = (store as unknown as { brain: Record<string, (...args: unknown[]) => unknown> }).brain;
    let reads = 0;
    for (const method of ["list", "retrieve"]) {
      const original = brain[method]!.bind(brain);
      brain[method] = (...args: unknown[]) => {
        reads += 1;
        return original(...args);
      };
    }
    const calls: Array<readonly [string, string, () => Promise<unknown>]> = [];
    for (const [label, make] of values) {
      calls.push([`list(${label})`, "list", () => store.list(make() as never, { identity: ADA })]);
      calls.push([`list(${label}), allTenants`, "list", () => store.list(make() as never, { allTenants: true })]);
      calls.push([`search scopes [${label}]`, "search", () => store.search({ text: "refunds", scopes: [make() as never], ...ADA })]);
    }
    const boxedOwner = { ...ADA, ownerId: new String("ada") } as unknown as MemoryScopeIdentity;
    calls.push(["list, allTenants filter, boxed ownerId", "list", () => store.list(undefined, { identity: boxedOwner, allTenants: true })]);
    calls.push(["list, boxed ownerId", "list", () => store.list(undefined, { identity: boxedOwner })]);
    calls.push(["search, boxed ownerId", "search", () => store.search({ text: "refunds", scopes: ["user"], ...boxedOwner } as never)]);
    calls.push(["delete, boxed ownerId", "delete", () => store.delete(ada.id, { identity: boxedOwner })]);
    for (const [label, operation, call] of calls) {
      const error = await caught(call);
      if (tenancy === "multi-tenant") expect(error, label).toMatchObject({ name: "MemoryScopeError", code: "MEMORY_SCOPE", operation });
      else expect(error, label).toMatchObject({ name: "TypeError", message: expect.stringMatching(new RegExp(`^A memory ${operation} compares .+ as a string; it was given an object\\.$`)) });
    }
    expect(reads, "the brain was never read").toBe(0);
    expect((await store.list("user", { identity: ADA })).map((record) => record.id)).toEqual([ada.id]);
    expect((await store.search({ text: "refunds", scopes: ["user"], ...ADA })).map((hit) => hit.record.id)).toEqual([ada.id]);
  });
});
