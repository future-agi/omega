import assert from "node:assert/strict";
import { test } from "node:test";
import { createMemoryEventLog, createMemoryScopeRef, createMemoryTranslator } from "@omega/memory";
import { main } from "./views.ts";

test("hierarchy inherits broader scopes, exact does not, parentScopes adds roots, claims need includeUnverified", async () => {
  assert.deepEqual(await main(), {
    hierarchy: ["Refunds need receipts.", "Ada prefers email."],
    withClaims: ["Refunds need receipts.", "Ada prefers email.", "Ada is on the Pro plan. [unverified]"],
    exact: ["Ada prefers email."],
    exactPlusOrg: ["Refunds need receipts.", "Ada prefers email."]
  });
});

test("id and version head the view; the same log and version give the same bytes", () => {
  const ada = createMemoryScopeRef({ id: "user:ada", scope: "user", userId: "ada" });
  const log = createMemoryEventLog({ now: () => "2026-09-25T00:00:00.000Z" });
  log.append({ id: "mev_1", kind: "observe", scope: ada, producer: { id: "p", source: "user" }, content: { text: "a" } });
  const translator = createMemoryTranslator({ id: "ada-context", version: "1", scope: ada });
  const view = translator.translate(log);
  assert.equal(view.translatorId, "ada-context");
  assert.equal(view.translatorVersion, "1");
  assert.equal(view.scopeInheritance, "hierarchy");
  assert.equal(JSON.stringify(view), JSON.stringify(translator.translate(log)));
  assert.throws(() => createMemoryTranslator({ id: " ", version: "1", scope: ada }), { code: "MEV_INVALID_TRANSLATOR_CONFIG" });
});
