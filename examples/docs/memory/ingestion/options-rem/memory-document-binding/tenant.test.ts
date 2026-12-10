import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument, requireDocumentBinding } from "@omega/memory";
import { main } from "./tenant.ts";

test("the extra orgId is stored; a binding without it is a different tenant, so nothing is replaced", async () => {
  assert.deepEqual(await main(), {
    records: ["acme / ops: Page the on-call lead.", "no org / ops: Restart the worker first."],
    unbound: "MEMING_MISSING_BINDING"
  });
});

test("each id the binding sets is copied onto the record, for every scope", async () => {
  const store = new InMemoryMemoryStore();
  const provenance = { sourceUri: "u", channel: "c", actor: "a" };
  await ingestMemoryDocument(
    {
      id: "note",
      text: "Prefers email.",
      binding: { scope: "session", sessionId: "s-1", ownerId: "ada", agentId: "desk", orgId: "acme" },
      provenance
    },
    { store }
  );
  const [record] = await store.list("session");
  assert.deepEqual(
    { sessionId: record?.sessionId, ownerId: record?.ownerId, agentId: record?.agentId, orgId: record?.orgId },
    { sessionId: "s-1", ownerId: "ada", agentId: "desk", orgId: "acme" }
  );
  assert.throws(() => requireDocumentBinding({ scope: "user", ownerId: "  " }, "d"), { code: "MEMING_MISSING_BINDING" });
  assert.throws(() => requireDocumentBinding(undefined, "d"), { code: "MEMING_MISSING_BINDING" });
});
