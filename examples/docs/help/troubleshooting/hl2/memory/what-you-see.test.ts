// Pins every message the Memory troubleshooting page quotes: the CLI transcripts and the library cases.
import assert from "node:assert/strict";
import { test } from "node:test";
import { CASES as CLI_CASES, main as cli } from "./cli.ts";
import { CASES, main } from "./what-you-see.ts";

const REFUSED = "Refusing to store a memory record the read path would reject";

test("the CLI refusals exit 1 with their messages, and the global-only notice exits 0", () => {
  const importance = cli("importance");
  assert.deepEqual(importance.statuses, [1]);
  assert.match(importance.transcript, /\nmemory put requires --importance <0\.\.1>\. /);
  const tenant = cli("tenant-id");
  assert.deepEqual(tenant.statuses, [1]);
  assert.ok(tenant.transcript.includes(`${REFUSED} (a workspace-scoped record must carry workspaceId).`));
  const scope = cli("scope-needs-id");
  assert.deepEqual(scope.statuses, [0, 1]);
  assert.ok(scope.transcript.includes("memory search cannot answer this query: --scope workspace requires --workspace-id."));
  const noTenant = cli("no-tenant");
  assert.deepEqual(noTenant.statuses, [0, 1]);
  assert.ok(noTenant.transcript.includes("it named no tenant, so it could only ever reach global records"));
  assert.ok(noTenant.transcript.includes("(name it with --workspace-id acme)"));
  const global = cli("global-only");
  assert.deepEqual(global.statuses, [0, 0]);
  assert.ok(global.transcript.includes("This query reached no records, but the store holds 1 workspace-scoped record"));
  const empty = cli("empty-store");
  // An empty file is a new, empty store: exit 0, and only the all-tenants notice is listed.
  assert.deepEqual(empty.statuses, [0, 0, 0]);
  assert.equal(empty.transcript, "$ omega memory list\nListing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).");
  // A file that is not valid JSON and not a sealed envelope fails closed with `sealed_damaged`, and names no file.
  const damaged = cli("damaged-store");
  assert.deepEqual(damaged.statuses, [0, 0, 1]);
  assert.equal(damaged.transcript, "$ omega memory list\nThe memory file is not a valid sealed envelope: it is damaged or is not sealed. It was not read as clear text (see migratePlaintext for a one-time migration).\n(exit status 1)");
});

test("the CLI fixes exit 0: a put with its id, a search that names the tenant, a restore over a damaged store, once it is moved aside", () => {
  assert.deepEqual(cli("fix-put").statuses, [0]);
  const search = cli("fix-search");
  assert.deepEqual(search.statuses, [0, 0]);
  assert.match(search.transcript, /mem_1 Deploys run on Fridays$/);
  const restore = cli("fix-restore");
  assert.deepEqual(restore.statuses, [0, 0, 0, 0, 0, 0]);
  assert.match(restore.transcript, /\$ omega memory list\nListing records of ALL tenants \(no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given\)\.\nmem_1 workspace Deploys run on Fridays$/);
  assert.ok(Object.keys(CLI_CASES).length >= 10);
});

export const EXPECTED: Readonly<Record<string, string>> = {
  "put-refused": `Error: ${REFUSED} (a user-scoped record must carry ownerId). A record accepted on write and dropped on load is silent data loss.`,
  "search-misses": "search: 0 records; list: 1 record",
  "missing-text": "MemoryQueryValidationError: A memory query needs `text` as a string (got nothing).",
  temporal: "MemoryTemporalError: Temporal envelope protocol must be omega-memory-temporal/v1; refusing to guess at an unknown format.",
  chain: '{"ok":false,"checkedEvents":1,"brokenAtSeq":2,"reason":"non_contiguous_seq"}\n[{"line":2,"code":"invalid_json"}]',
  "not-promoting": "MemoryEventLogError: MemoryEvent promote requires a PromotionDecision that allows promotion.",
  "process-memory": "first run saw 0 notes; second run saw 0 notes"
};

test("every library case prints the text the page quotes", async () => {
  assert.deepEqual(Object.keys(CASES).sort(), Object.keys(EXPECTED).sort());
  for (const [name, text] of Object.entries(EXPECTED)) assert.equal(await main(name), text, name);
});
