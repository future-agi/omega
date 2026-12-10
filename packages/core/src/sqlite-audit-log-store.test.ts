import { mkdtemp } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { authorizeOmegaOperation, SqliteOmegaAuditLogStore, type OmegaAccessPolicy } from "./index.js";

const policy: OmegaAccessPolicy = {
  roles: [{ role: "admin", grants: [{ resource: "*", actions: ["*"] }] }],
  defaultDecision: "deny"
};

function allow(principalId = "admin-1", action = "promote", resource = "release") {
  return authorizeOmegaOperation({ id: principalId, roles: ["admin"] }, { action, resource }, policy);
}
function deny(principalId = "viewer-1", action = "promote", resource = "release") {
  return authorizeOmegaOperation({ id: principalId, roles: ["viewer"] }, { action, resource }, policy);
}

async function tempDbPath(): Promise<string> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-sqlite-audit-"));
  return path.join(dir, "audit.db");
}

describe("SqliteOmegaAuditLogStore", () => {
  const opened: SqliteOmegaAuditLogStore[] = [];
  const track = (store: SqliteOmegaAuditLogStore) => {
    opened.push(store);
    return store;
  };

  afterEach(() => {
    while (opened.length > 0) {
      try {
        opened.pop()?.close();
      } catch {
        // already closed by the test
      }
    }
  });

  it("records allow and deny, lists most-recent first, and resolves get by entryId", async () => {
    const store = track(await SqliteOmegaAuditLogStore.open(await tempDbPath()));
    const first = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const second = await store.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });

    const all = await store.list();
    expect(all.map((e) => e.entryId)).toEqual([second.entryId, first.entryId]); // most-recent first
    expect(all[0].authorization.decision).toBe("deny");
    expect(all[1].authorization.decision).toBe("allow");

    const got = await store.get(first.entryId);
    expect(got?.authorization.decision).toBe("allow");
    expect(got?.recordedAt).toBe("2026-06-02T00:00:00.000Z");
    expect(await store.get("nope")).toBeUndefined();
  });

  it("is append-only: identical decisions at different times are distinct entries (no fingerprint dedup)", async () => {
    const store = track(await SqliteOmegaAuditLogStore.open(await tempDbPath()));
    const a = await store.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    const b = await store.record(allow(), { recordedAt: "2026-06-02T00:00:02.000Z" });
    expect(a.entryId).not.toBe(b.entryId); // append-position index advances even with identical fingerprint
    expect(a.authorization.fingerprint).toBe(b.authorization.fingerprint);
    expect((await store.list()).length).toBe(2);
  });

  it("filters by decision and principalId, and caps with limit", async () => {
    const store = track(await SqliteOmegaAuditLogStore.open(await tempDbPath()));
    await store.record(allow("admin-1"), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await store.record(deny("viewer-1"), { recordedAt: "2026-06-02T00:00:01.000Z" });
    await store.record(deny("viewer-2"), { recordedAt: "2026-06-02T00:00:02.000Z" });

    expect((await store.list({ decision: "deny" })).length).toBe(2);
    expect((await store.list({ principalId: "admin-1" })).length).toBe(1);
    expect((await store.list({ decision: "deny", limit: 1 })).length).toBe(1);
    expect((await store.list({ resource: "release", action: "promote" })).length).toBe(3);
  });

  it("survives a simulated restart: a fresh instance on the same DB file reads prior entries", async () => {
    const dbPath = await tempDbPath();

    const writer = track(await SqliteOmegaAuditLogStore.open(dbPath));
    const first = await writer.record(allow(), { recordedAt: "2026-06-02T00:00:00.000Z" });
    await writer.record(deny(), { recordedAt: "2026-06-02T00:00:01.000Z" });
    writer.close();
    opened.pop(); // closed explicitly; drop from tracked list

    // Reopen as a separate instance — the durability proof.
    const reader = track(await SqliteOmegaAuditLogStore.open(dbPath));
    const reloaded = await reader.list();
    expect(reloaded.length).toBe(2);
    expect(reloaded.map((e) => e.authorization.decision)).toEqual(["deny", "allow"]); // most-recent first
    expect(reloaded[1].authorization.reasons.length).toBeGreaterThan(0);
    expect((await reader.get(first.entryId))?.authorization.decision).toBe("allow");

    // Append continues the ledger sequence: new entryId index extends past the prior count.
    const third = await reader.record(deny("viewer-9"), { recordedAt: "2026-06-02T00:00:02.000Z" });
    expect(third.entryId).toContain("audit-000000000002-");
    expect((await reader.list()).length).toBe(3);
  });
});
