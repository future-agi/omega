import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./spec.ts";

test("every spec field lands on the record; importance is clamped to 1; the title is stored and tagged", async () => {
  assert.deepEqual(await main(), {
    receipt: "holidays-2026",
    record: { kind: "procedural", importance: 1, tags: ["hr", "calendar", "holiday calendar", "holidays"] },
    ingest: {
      channel: "connector:text",
      actor: "hr-sync",
      sourceUpdatedAt: "2026-09-01T00:00:00.000Z",
      team: "people-ops"
    },
    title: "Holiday calendar"
  });
});

test("ingestMemorySource refuses an empty spec.id or spec.actor and writes nothing", async () => {
  const { InMemoryMemoryStore, ingestMemorySource } = await import("@omega/memory");
  const store = new InMemoryMemoryStore();
  const binding = { scope: "org", orgId: "acme" } as const;
  const source = { uri: "file:///a.txt", text: "Offices close early." };
  await assert.rejects(ingestMemorySource(source, { id: "", binding, actor: "hr-sync" }, { store }), { code: "MEMING_INVALID_DOCUMENT" });
  await assert.rejects(ingestMemorySource(source, { id: "a", binding, actor: "" }, { store }), { code: "MEMING_INVALID_DOCUMENT" });
  assert.deepEqual(await store.list("org"), []);
});
