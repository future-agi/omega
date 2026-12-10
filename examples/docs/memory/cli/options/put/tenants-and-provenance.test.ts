// Each tenant scope binds its id, the org scope through --org-id; --metadata is stored as given;
// --provenance-source and --provenance-note re-attribute the provenance header, and an unknown source
// is refused.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./tenants-and-provenance.ts";

test("agent, session, global and org scopes, metadata and provenance", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  assert.deepEqual(runs.map((run) => run.status), [0, 0, 0, 0, 0, 1, 0]);
  assert.match(runs[5]!.stderr, /^--provenance-source must be one of: runtime, learning, tool, conversation, user/);

  const [agent, session, global, org, vendor] = store.records;
  assert.equal(agent?.agentId, "billing");
  assert.equal(session?.sessionId, "call-42");
  assert.equal(global?.scope, "global");
  assert.equal(org?.scope, "org");
  assert.equal(org?.orgId, "acme");
  assert.equal(vendor?.metadata?.ticket, "OPS-7");
  const provenance = vendor?.metadata?.provenance as Record<string, unknown>;
  assert.equal(provenance.source, "import");
  assert.equal(provenance.note, "CRM import");
  assert.equal(store.records.length, 5);
  assert.match(runs[6]!.stdout, /Vendor Kestrel is on net-45 terms\.\n {4}source=import gate=admitted at=/);
});
