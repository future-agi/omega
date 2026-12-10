import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, createMemoryTranslator } from "@omega/memory";
import { main } from "./scope-ref.ts";

test("identity fields decide containment; a blank id is dropped and widens the scope", async (t) => {
  t.mock.method(console, "log", () => {});
  const { views, typo, adaChat, refused } = await main();
  assert.deepEqual(views["Ada"], [
    "Acme closes on Fridays.", "Ada prefers email.", "Meant for one user.", "Support hours are 9 to 5."
  ]);
  // The narrower session scope also sees its user's and org's events; the user view does not see the chat.
  assert.ok(views["Ada's chat"].includes("Ada asked about invoice 1182."));
  assert.ok(!views["Ada"].includes("Ada asked about invoice 1182."));
  // Bob sees the org and the event whose blank userId was dropped, never Ada's.
  assert.ok(views["Bob"].includes("Meant for one user."));
  assert.ok(!views["Bob"].includes("Ada prefers email."));
  // An unbound non-global ref contains only itself (plus global events).
  assert.deepEqual(views["chat 42"], ["Chat 42 is about shipping.", "Support hours are 9 to 5."]);
  assert.equal("userId" in typo, false);
  assert.equal(typo.protocol, "omega-memory-scope-ref/v0");
  assert.deepEqual(adaChat.metadata, { channel: "web" });
  assert.equal(refused, "id is required.");
});

test("every identity field narrows a view the same way", () => {
  const fields = [
    "tenantId", "orgId", "workspaceId", "userId", "agentId", "processId", "societyId", "sessionId", "lineageId"
  ] as const;
  for (const field of fields) {
    const log = createMemoryEventLog();
    const producer = { id: "p", source: "runtime" as const };
    const mine = createMemoryScopeRef({ id: `${field}:a`, scope: "user", [field]: "a" });
    const theirs = createMemoryScopeRef({ id: `${field}:b`, scope: "user", [field]: "b" });
    log.append({ kind: "observe", scope: mine, producer, content: { text: "mine" } });
    log.append({ kind: "observe", scope: theirs, producer, content: { text: "theirs" } });
    const view = createMemoryTranslator({ id: "v", version: "1", scope: mine }).translate(log);
    assert.deepEqual(view.entries.map((entry) => entry.text), ["mine"], field);
  }
});
