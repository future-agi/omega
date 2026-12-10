// The how-to's outcome: each run recalls its own tenant's records and the shared ones, a run that
// drops its orgId recalls no org records at all, the model of one tenant is never shown another's
// policy, and the admission verdict names the gate that held a record back.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, memoryAdmissionVerdict } from "@omega/memory";
import { main as check } from "./isolate-tenants-check.ts";
import { seedHelpdesk } from "./isolate-tenants.ts";

test("the page's output: what each caller's run recalled, and why Globex's policy was withheld", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await check();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "alice@acme: Support hours: 09:00 to 17:00 UTC. | Acme refund policy: full refund within 30 days." +
      " | Alice wants refund updates by email.",
    "dan@globex: Support hours: 09:00 to 17:00 UTC. | Globex refund policy: store credit within 14 days." +
      " | Dan wants refund updates by phone.",
    "alice, no orgId: Support hours: 09:00 to 17:00 UTC. | Alice wants refund updates by email.",
    "Globex policy for alice@acme: admitted=false, gate=tenant_identity"
  ]);
});

test("what each model was shown", async (t) => {
  t.mock.method(console, "log", () => {});
  const { requests } = await check();
  const [acme, globex, noOrg] = requests.map((request) => request.view.system);
  assert.ok(acme!.includes("Acme refund policy") && !acme!.includes("Globex") && !acme!.includes("Dan wants"));
  assert.ok(globex!.includes("Globex refund policy") && !globex!.includes("Acme") && !globex!.includes("Alice"));
  assert.equal(noOrg!.includes("refund policy:"), false, "a dropped orgId fails closed");
});

test("a search applies the same gate: orgId in, that org only; orgId out, no org records", async () => {
  const store = new InMemoryMemoryStore();
  const seeded = await seedHelpdesk(store);
  const org = (orgId?: string) =>
    store.search({ text: "refund policy", scopes: ["org"], ...(orgId !== undefined ? { orgId } : {}) });
  assert.deepEqual((await org("acme")).map((hit) => hit.record.id), [seeded.acmePolicy.id]);
  assert.deepEqual(await org(), []);
  const query = { text: "", scopes: ["user" as const], ownerId: "alice" };
  assert.equal(memoryAdmissionVerdict(seeded.danNote, query).gate, "tenant_identity");
  assert.equal(memoryAdmissionVerdict(seeded.aliceNote, query).admitted, true);
});

test("with ownerId as well, an org record owned by someone else is withheld", async () => {
  const store = new InMemoryMemoryStore();
  const bobs = await store.put({ scope: "org", orgId: "acme", ownerId: "bob", content: "Bob's refund draft.", tags: [], importance: 0.5 });
  const shared = await store.put({ scope: "org", orgId: "acme", content: "Acme refund policy.", tags: [], importance: 0.5 });
  const hits = await store.search({ text: "refund", scopes: ["org"], orgId: "acme", ownerId: "alice" });
  assert.deepEqual(hits.map((hit) => hit.record.id), [shared.id]);
  assert.equal(memoryAdmissionVerdict(bobs, { text: "refund", scopes: ["org"], orgId: "acme", ownerId: "alice" }).gate, "owner_mismatch");
});

test("put refuses a tenant scope without its id", async () => {
  const store = new InMemoryMemoryStore();
  await assert.rejects(
    store.put({ scope: "org", content: "No tenant.", tags: [], importance: 0.5 }),
    /org/
  );
});
