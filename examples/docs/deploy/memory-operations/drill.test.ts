// The record-store backup, check and restore commands the page tells an operator to run, run for
// real against this checkout's CLI in a temporary directory.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { FileMemoryStore, recordOperationalLesson } from "@omega/memory";
import { BACKUP, PRUNE, RESTORE, main } from "./drill.ts";
import { OpsSession, REPO } from "./ops-session.ts";

const PAGE =
  readFileSync(join(REPO, "docs/public-docs/deploy/memory-operations.md"), "utf8") +
  "\n" +
  readFileSync(join(REPO, "docs/public-docs/deploy/memory-operations-recovery.md"), "utf8");
const DAY = 86_400_000;

test("the page's backup and restore steps are the commands this drill runs", () => {
  for (const command of [...BACKUP, ...RESTORE, ...PRUNE]) assert.ok(PAGE.includes(`\n${command}\n`), command);
});

test("check that it works: an emptied store fails, the backup checks out, and the restore brings both records back", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { transcript, runs } = await main();
  assert.equal(log.mock.calls.length, 1);
  const list = runs.filter((run) => run.command === "omega memory list");
  assert.equal(list[0]!.status, 0);
  assert.doesNotMatch(list[0]!.stdout, /net-45/, "the emptied store lists none of the records");
  assert.equal(runs.find((run) => run.command === RESTORE[0])!.stdout, "backups/nightly.json: OK\n");
  assert.equal(runs.find((run) => run.command === RESTORE[2])!.status, 0);
  assert.equal(list[1]!.status, 0);
  // A bare `omega memory list` is the operator view: its first line says it lists every tenant's records.
  const [allTenants, ...records] = list[1]!.stdout.trim().split("\n");
  assert.equal(allTenants, "Listing records of ALL tenants (no --org-id, --workspace-id, --owner-id, --user-id, --agent-id or --session-id given).");
  assert.deepEqual(
    records.map((line) => line.split(" ").slice(2).join(" ")),
    ["Vendor invoices are net-45.", "Deploys need two approvals."]
  );
  const operations = runs.find((run) => run.command === "omega memory operations")!;
  assert.deepEqual(
    operations.stdout.trim().split("\n").map((line) => line.split(" ")[1]),
    ["record.put", "record.put", "snapshot.create", "snapshot.restore"],
    "--replace-operations brings the operation log back from the bundle"
  );
  assert.match(transcript, /^\$ omega memory put /);
  assert.doesNotMatch(transcript, /mem_[0-9a-f]{8}-/);
});

test("both the recorded hash and the restore itself catch an edited bundle", (t) => {
  const ops = new OpsSession();
  t.after(() => ops.dispose());
  ops.sh('omega memory put --content "Vendor invoices are net-45." --importance 0.8 --workspace-id acme');
  for (const command of BACKUP) ops.sh(command);
  ops.sh("sed -i.orig 's/net-45/net-90/' backups/nightly.json");
  const check = ops.sh(RESTORE[0]);
  assert.equal(check.status, 1);
  assert.match(check.stdout, /backups\/nightly\.json: FAILED/);
  const restore = ops.sh(RESTORE[2]);
  assert.notEqual(restore.status, 0, "the restore refuses the edited bundle");
  assert.match(restore.stdout + restore.stderr, /does not match its fingerprint/);
  assert.match(ops.sh("omega memory list").stdout, /Vendor invoices are net-45\./);
  const forced = ops.sh(`${RESTORE[2]} --allow-fingerprint-mismatch`);
  assert.equal(forced.status, 0, "the operator can still restore it on purpose");
  assert.match(ops.sh("omega memory list").stdout, /Vendor invoices are net-90\./);
});

test("the session replaces ids and times with stable placeholders", (t) => {
  const ops = new OpsSession();
  t.after(() => ops.dispose());
  const text = "memory mem_0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b stored at=2026-09-25T10:00:00.000Z; memb_314360e2";
  assert.equal(ops.normalize(text), "memory mem_1 stored at=<time>; memb_1");
  assert.equal(ops.normalize("mem_0f1e2d3c-4b5a-6978-8a9b-0c1d2e3f4a5b again"), "mem_1 again");
  assert.equal(ops.normalize("memb_f51c9532ac2963f8fecaeda0585b1d8e7a2b51b6dfc774d3f0895d1d482de4e7"), "memb_2", "a v2 bundle id is 64 hex");
});

test("the scheduled step: the dry run lists an expired lesson, --apply removes it, and the consolidation pass runs once a day", async (t) => {
  const ops = new OpsSession();
  t.after(() => ops.dispose());
  const store = new FileMemoryStore(join(ops.dir, ".omega/chat-memory.json"));
  const lesson = { tags: [], importance: 0.4, agentId: "support-bot", ttlMs: DAY };
  await recordOperationalLesson(store, { ...lesson, content: "AVOID: calling the billing API twice.", now: () => Date.now() - 3 * DAY });
  await recordOperationalLesson(store, { ...lesson, content: "AVOID: retrying a 401." });

  const dryRun = ops.sh(PRUNE[0]);
  assert.equal(dryRun.status, 0, dryRun.stderr);
  assert.match(dryRun.stdout, /^memory lessons purge-expired \(dry run, nothing written\): 1 expired lesson\(s\) in \.omega\/chat-memory\.json\n/);
  assert.match(dryRun.stdout, /inspected 2 record\(s\); 1 lesson\(s\) still within their TTL/);
  assert.match(dryRun.stdout, /\n  mem_\S+ agent expired 2d ago \(/, "the expired lesson, by id");
  assert.match(dryRun.stdout, /Pass --apply to remove them\./);
  assert.equal((await new FileMemoryStore(join(ops.dir, ".omega/chat-memory.json")).list()).length, 2, "the dry run wrote nothing");

  const purge = ops.sh(PRUNE[1]);
  assert.equal(purge.status, 0, purge.stderr);
  assert.match(purge.stdout, /^memory lessons purge-expired: removed 1 of 1 expired lesson\(s\)/);
  const left = await new FileMemoryStore(join(ops.dir, ".omega/chat-memory.json")).list();
  assert.deepEqual(left.map((record) => record.content), ["AVOID: retrying a 401."]);
  assert.match(ops.sh(PRUNE[0]).stdout, /: 0 expired lesson\(s\)/);

  const first = ops.sh(PRUNE[2]);
  assert.equal(first.status, 0, first.stderr);
  assert.match(first.stdout, /^memory consolidation cycle: held; /, "the first pass writes a receipt and applies nothing");
  const second = ops.sh(PRUNE[2]);
  assert.match(second.stdout, /^memory consolidation cycle: skipped; next \d{4}-/, "not due again for a day");
  assert.ok(ops.read(".omega/memory-consolidation-receipts.json").length > 0);

  // The held receipt cannot be applied as it is: it waits for eval evidence.
  const receiptId = /^\S+ (memconrec_\S+) held\/hold /m.exec(ops.sh("omega memory consolidation receipt list").stdout)?.[1];
  assert.ok(receiptId, "the cycle's receipt is listed as held");
  const rehearse = ops.sh(`omega memory consolidation receipt rehearse --receipt ${receiptId} --rehearsed-action all --out rehearsal.json`);
  assert.match(rehearse.stdout, /^memory consolidation apply rehearsal: held\/hold; /);
  ops.sh("omega memory snapshot export --out backups/now.json --store .omega/chat-memory.json");
  const apply = ops.sh(
    `omega memory consolidation receipt apply --receipt ${receiptId} --bundle backups/now.json --rehearsal rehearsal.json --mode apply --store .omega/chat-memory.json`
  );
  assert.match(apply.stdout, /^memory consolidation apply: blocked\/apply; /);
  const checks = JSON.parse(ops.sh(`omega memory consolidation receipt get ${receiptId} --json`).stdout).receipt.checks as { name: string; status: string }[];
  const pending = checks.filter((check) => check.status === "pending").map((check) => check.name);
  assert.ok(pending.includes("eval_evidence"), pending.join(", "));
  assert.equal((await new FileMemoryStore(join(ops.dir, ".omega/chat-memory.json")).list()).length, 1, "nothing was applied");
});
