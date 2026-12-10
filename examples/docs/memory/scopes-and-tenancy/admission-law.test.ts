// The verdicts match what search() does, gate by gate, including the session_mismatch that withholds
// a user record carrying a sessionId from every other session.
import assert from "node:assert/strict";
import { test } from "node:test";
import { InMemoryMemoryStore, memoryAdmissionVerdict } from "@omega/memory";
import { main } from "./admission-law.ts";

test("each query is admitted or withheld by the named gate", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "owner, same session   admitted",
    "owner, no session     admitted",
    "owner, other session  withheld by session_mismatch",
    "other owner           withheld by tenant_identity",
    "no owner              withheld by tenant_identity",
    "scope not asked       withheld by scope_not_requested",
    "tag not carried       withheld by tag_mismatch"
  ]);
});

test("the verdict agrees with search, and gives the gate's detail", async () => {
  const store = new InMemoryMemoryStore();
  const record = await store.put({ scope: "workspace", workspaceId: "alpha", content: "Alpha ships on Thursdays.", tags: [], importance: 0.5 });
  const query = { text: "ships Thursdays", scopes: ["workspace" as const], workspaceId: "beta" };
  assert.deepEqual(await store.search(query), []);
  assert.deepEqual(memoryAdmissionVerdict(record, query), {
    admitted: false,
    gate: "tenant_identity",
    detail: 'fail-closed tenant gate: "workspace" scope requires a matching tenant id on the query'
  });
  assert.equal((await store.search({ ...query, workspaceId: "alpha" })).length, 1);
});

test("expired and quarantined records are withheld before the tenant gate", async () => {
  const store = new InMemoryMemoryStore();
  const expired = await store.put({ scope: "global", content: "Old promo code.", tags: [], importance: 0.5, metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } });
  assert.equal(memoryAdmissionVerdict(expired, { text: "promo", scopes: ["global"] }).gate, "expired");
  const held = await store.put({ scope: "global", content: "Unreviewed.", tags: [], importance: 0.1, metadata: { omegaQuarantine: { quarantined: true } } });
  assert.equal(memoryAdmissionVerdict(held, { text: "x", scopes: ["global"] }).gate, "quarantined");
});

test("a scope outside the six names is refused on write", async () => {
  const store = new InMemoryMemoryStore();
  await assert.rejects(
    store.put({ scope: "team" as never, content: "Team lunch is on Friday.", tags: [], importance: 0.5 }),
    /scope must be a memory scope \(got "team"\)/
  );
});

test("extra ids filter; orgId is a boundary on every scope but global: an owner's user record never reaches another org", async () => {
  const store = new InMemoryMemoryStore();
  const note = await store.put({ scope: "user", ownerId: "alice", orgId: "acme", content: "Alice likes Python.", tags: [], importance: 0.5 });
  assert.deepEqual(memoryAdmissionVerdict(note, { text: "x", scopes: ["user"], ownerId: "alice", orgId: "acme" }), { admitted: true });
  const elsewhere = memoryAdmissionVerdict(note, { text: "x", scopes: ["user"], ownerId: "alice", orgId: "globex" });
  assert.equal(elsewhere.admitted, false);
  assert.equal(elsewhere.gate, "tenant_identity");
  const shared = await store.put({ scope: "global", workspaceId: "w1", content: "Shared.", tags: [], importance: 0.5 });
  assert.equal(memoryAdmissionVerdict(shared, { text: "x", scopes: ["global"], workspaceId: "w2" }).gate, "workspace_mismatch");
});

test("the scope-identity helpers apply the identity gates (6 to 10), not the rest of the law", async () => {
  const { filterMemoryRecordsForScopeIdentity, memoryRecordVisibleToScopeIdentity } = await import("@omega/memory");
  const store = new InMemoryMemoryStore();
  const orgNote = await store.put({ scope: "org", orgId: "acme", ownerId: "bob", content: "Bob runs the Acme budget.", tags: [], importance: 0.5 });
  const expired = await store.put({ scope: "global", content: "Old promo code.", tags: [], importance: 0.5, metadata: { expiresAt: "2000-01-01T00:00:00.000Z" } });
  const held = await store.put({ scope: "global", content: "Unreviewed.", tags: [], importance: 0.1, metadata: { omegaQuarantine: { quarantined: true } } });
  const identity = { orgId: "acme", ownerId: "alice" };

  assert.deepEqual(filterMemoryRecordsForScopeIdentity([orgNote, expired, held], identity), [expired, held]);
  assert.equal(memoryAdmissionVerdict(orgNote, { text: "budget", scopes: ["org"], ...identity }).gate, "owner_mismatch");
  assert.equal(memoryRecordVisibleToScopeIdentity(orgNote, identity), false, "withheld, as search withholds it");
  assert.equal(memoryRecordVisibleToScopeIdentity(orgNote, { orgId: "acme", ownerId: "bob" }), true);
  assert.equal(memoryAdmissionVerdict(expired, { text: "promo", scopes: ["global"], ...identity }).gate, "expired");
  assert.equal(memoryAdmissionVerdict(held, { text: "x", scopes: ["global"], ...identity }).gate, "quarantined");
  assert.equal(memoryRecordVisibleToScopeIdentity(orgNote, {}), false, "an org record needs its orgId");
  assert.equal(memoryRecordVisibleToScopeIdentity(expired, {}), true, "a global record passes an empty identity");
});
