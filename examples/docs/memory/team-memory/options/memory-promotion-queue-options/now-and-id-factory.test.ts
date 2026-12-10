// Default ids count from mpq_0001; idFactory replaces them; now stamps proposals and decisions.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./now-and-id-factory.ts";

test("now and idFactory", async () => {
  assert.deepEqual(await main(), {
    defaultIds: ["mpq_0001", "mpq_0002"],
    stamped: { id: "acme-promo-100", proposedAt: "2026-09-01T09:00:00.000Z" },
    decided: { status: "rejected", decidedAt: "2026-09-01T09:00:00.000Z" }
  });
});
