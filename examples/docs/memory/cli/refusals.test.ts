// A put with no --importance or no tenant id writes nothing and exits 1. A search that names no
// tenant, or names a tenant scope without its id, is refused with exit 1; under --json the refusal
// is a JSON object on stdout with a stable code. --scope global is an answerable query: exit 0.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main } from "./refusals.ts";

test("refused writes and unbound queries", async (t) => {
  t.mock.method(console, "log", () => {});
  const { runs, store } = await main();
  const [noImportance, noTenant, stored, unbound, scopeWithoutId, global, json, list] = runs;

  assert.equal(noImportance?.status, 1);
  assert.match(noImportance!.stderr, /^memory put requires --importance <0\.\.1>/);
  assert.equal(noTenant?.status, 1);
  assert.match(noTenant!.stderr, /a workspace-scoped record must carry workspaceId/);
  assert.equal(stored?.status, 0);
  assert.equal(store.records.length, 1, "only the complete put was stored");

  assert.equal(unbound?.status, 1);
  assert.match(unbound!.stderr, /named no tenant/);
  assert.equal(unbound!.stdout, "", "a refusal prints nothing on stdout without --json");
  assert.equal(scopeWithoutId?.status, 1);
  assert.match(scopeWithoutId!.stderr, /--scope workspace requires --workspace-id/);

  assert.equal(global?.status, 0, "an explicit scope makes the empty result a real answer");
  assert.match(global!.stdout, /This query reached no records, but the store holds 1 workspace-scoped record/);

  assert.equal(json?.status, 1);
  const refusal = JSON.parse(json!.stdout) as { ok: boolean; error: { code: string; remedies: string[] } };
  assert.equal(refusal.ok, false);
  assert.equal(refusal.error.code, "memory-scope-tenant-unnamed");
  assert.deepEqual(refusal.error.remedies, ["--workspace-id acme", "--scope global"]);

  assert.equal(list?.status, 0);
  assert.match(list!.stdout, /workspace Deploys need the staging smoke test first\./, "list applies no recall law");
});
