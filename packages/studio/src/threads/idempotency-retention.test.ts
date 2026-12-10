// The server half of Home's send cutoff: packages/studio-ui/src/home/start-conversation.ts mirrors this store's key
// retention, and packages/studio-ui/src/home/home-recovery.test.ts pins Home's cutoff to the same 24 hours.
import { describe, expect, it } from "vitest";
import { openStudioSqlite } from "../store/sqlite.js";
import { setupIdempotencySchema, StudioIdempotencyStore, STUDIO_IDEMPOTENCY_TTL_MS } from "./idempotency.js";

describe("idempotency key retention in the SQLite-backed store", () => {
  it("is 24 hours, the window Home's send cutoff mirrors", () => {
    expect(STUDIO_IDEMPOTENCY_TTL_MS).toBe(24 * 60 * 60 * 1000);
  });

  it.each(["thread", "run"] as const)("replays a %s key just inside its window and admits a fresh operation at exact expiry", async (resource) => {
    const fingerprint = resource === "run" ? "run" : "create";
    const db = await openStudioSqlite(":memory:");
    try {
      setupIdempotencySchema(db);
      let now = Date.parse("2026-11-02T10:00:00Z");
      const store = new StudioIdempotencyStore(db, () => new Date(now));
      expect(store.begin("key", fingerprint).kind).toBe("new");
      store.attach("key", resource, `${resource}_1`);
      now += STUDIO_IDEMPOTENCY_TTL_MS - 1;
      expect(store.begin("key", fingerprint).kind, "the real store still replays just inside its window").toBe("replay");
      now += 1;
      expect(store.begin("key", fingerprint).kind, "the real store admits a fresh operation at exact expiry").toBe("new");
    } finally { db.close(); }
  });
});
