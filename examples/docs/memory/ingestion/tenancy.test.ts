import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, ingestMemoryDocument, requireDocumentBinding } from "@omega/memory";
import { main } from "./tenancy.ts";

test("re-ingest replaces within one tenant only; an incomplete binding is refused", async () => {
  assert.deepEqual(await main(), {
    records: ["tenant-a: Kestrel Logistics is our haulage partner.", "tenant-b: Ebro Fibres supplies our paper and card."],
    unbound: "MEMING_MISSING_BINDING"
  });
});

test("each scope needs its id; global is accepted only when named; provenance is required", async () => {
  const cases = [
    [{ scope: "user" }, "ownerId"],
    [{ scope: "org" }, "orgId"],
    [{ scope: "agent" }, "agentId"],
    [{ scope: "session" }, "sessionId"]
  ] as const;
  for (const [binding, field] of cases) {
    assert.throws(() => requireDocumentBinding(binding, "d"), { code: "MEMING_MISSING_BINDING", message: new RegExp(field) });
  }
  assert.deepEqual(requireDocumentBinding({ scope: "global" }, "d"), { scope: "global" });
  const store = new InMemoryMemoryStore();
  await assert.rejects(
    ingestMemoryDocument(
      { id: "d", text: "x", binding: { scope: "global" }, provenance: { sourceUri: "u", channel: "c", actor: " " } },
      { store }
    ),
    { code: "MEMING_INVALID_DOCUMENT", message: /missing provenance\.actor/ }
  );
});
