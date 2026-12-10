// The society capability plane: members act through the handles it issues; publishing needs
// capability:publish and a passing test; adopters get a callable tool and the author's hints with a
// reset confidence; an identity the plane did not issue is refused; with a sharedMemoryPlane, the
// publish and the adoption are each recorded.
import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createAgentSociety, createSharedMemoryPlane, createSkillLibrary, createSocietyCapabilityPlane,
  createToolSkillRecord
} from "@omega/core";
import { main } from "./capability-plane.ts";

test("register, publish with authority and a passing test, adopt a callable tool", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { plane, adopted } = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "raj publishes: permission_denied",
    "ana publishes: ana/csv_sum:society:pub_1, tests passed true",
    'raj adopts: csv_sum, approval always, hint "strip the currency symbol before parsing"',
    'confidence: author {"alpha":9,"beta":1}, adopter {"alpha":1,"beta":1}',
    "a declared identity adopts: identity_not_issued"
  ]);
  assert.ok(adopted.ok && adopted.toolSkillRecord.version === 1, "the adopter's copy is a new version");
  assert.ok(adopted.ok && adopted.entry.lineageParentKey === "ana/csv_sum");
  assert.ok(adopted.ok && adopted.capability.digest.startsWith("sha256:"));
  assert.equal(plane.societyCapabilityCount, 1);
});

test("a non-member gets no handle, and a shared memory plane records the publish and the adoption", async () => {
  const embedder = { id: "zero", embed: () => [1, 0, 0, 0] };
  const society = createAgentSociety({
    id: "s", purpose: "p",
    members: [
      { endpoint: { id: "ana", kind: "agent" }, role: "builder", authority: ["capability:publish"] },
      { endpoint: { id: "raj", kind: "agent" }, role: "analyst" }
    ]
  });
  const memory = createSharedMemoryPlane({
    society,
    policy: { societyId: "s", tenantId: "t", scopes: { shared: { read: true, write: true }, society: { read: true, write: true } } }
  });
  const runner = { run: async () => 1 };
  const plane = createSocietyCapabilityPlane({
    society, policy: { societyId: "s" }, skillLibrary: createSkillLibrary(embedder), sharedMemoryPlane: memory, runner
  });
  assert.throws(() => plane.forMember("not-a-member"), /not a member/);
  const ana = plane.forMember("ana");
  await ana.registerPrivate({
    libraryKey: "k", toolName: "t", description: "d", implementationRef: "r", inputSchema: {}, createdAtRef: "1"
  }, createToolSkillRecord("t"), { code: "function run(){ return 1; }", tests: [{ input: {}, expected: 1 }] });
  const published = await ana.propose("k");
  assert.ok(published.ok);
  const adopted = await plane.forMember("raj").adopt(published.societyLibraryKey);
  assert.ok(adopted.ok);
  const types = (await memory.planeFor("ana").recall("t")).map((hit) => hit.metadata?.["type"]).sort();
  assert.deepEqual(types, ["society-capability-adoption", "society-capability-published"]);
});
