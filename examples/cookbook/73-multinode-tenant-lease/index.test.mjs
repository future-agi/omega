// Keyless test for cookbook 73. Run: node --test examples/cookbook/73-multinode-tenant-lease/index.test.mjs
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, existsSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { before, test } from "node:test";
import { tempDir } from "../_shared/fixtures.mjs";
import { NODE_SCRIPT, runMultinodeDrill } from "./index.mjs";
import { createPsqlQueryClient } from "../../multinode/pg-client.mjs";

// No model is involved; this keeps the file in line with the other cookbooks.
delete process.env.OMEGA_LIVE_VERTEX;

const TTL_MS = 3000;
let s;
before(async () => {
  s = await runMultinodeDrill({ ttlMs: TTL_MS, renewMs: 1000 });
});

test("two processes share one SQLite control plane and own disjoint tenants", () => {
  assert.match(s.store, /^sqlite\(.*control-plane\.sqlite\) .*multiWriter=true$/);
  assert.equal(s.aTakesAcme.status, 200);
  assert.deepEqual([s.aTakesAcme.body.nodeId, s.aTakesAcme.body.token, s.aTakesAcme.body.resumed], ["node-a", 1, false]);
  assert.equal(s.bTakesGlobex.status, 200);
  assert.equal(s.bTakesGlobex.body.nodeId, "node-b");
  assert.deepEqual(s.owned.a.tenants, ["acme"]);
  assert.deepEqual(s.owned.b.tenants, ["globex"]);
});

test("a second node is refused with a 409 that names the owner, and can still read the journal", () => {
  assert.equal(s.bRefusedAcme.status, 409);
  assert.equal(s.bRefusedAcme.body.error, "lease_held");
  assert.equal(s.bRefusedAcme.body.currentOwnerId, "node-a");
  assert.equal(s.bRefusedAcme.body.nodeId, "node-b");
  assert.equal(s.journalFromNonOwner.currentOwnerId, "node-a");
  assert.deepEqual(s.journalFromNonOwner.entries.map((entry) => entry.payload.step), ["a-1"]);
});

test("the router follows one 409 to the owner, then goes straight there from its cache", () => {
  // acme hashes to node-b, which does not own it: two hops the first time, one after the cache learns.
  assert.equal(s.routerFirstGuess, "node-b");
  const [first, second] = s.viaRouter;
  assert.deepEqual([first.status, first.routedTo, first.hops, first.body.nodeId], [200, "node-a", "2", "node-a"]);
  assert.deepEqual([second.status, second.routedTo, second.hops], [200, "node-a", "1"]);
});

test("after a SIGKILL the lease holds until the TTL runs out, then the other node takes over", () => {
  assert.equal(s.bRightAfterCrash.status, 409);
  assert.equal(s.bRightAfterCrash.body.error, "lease_held");
  assert.equal(s.bRightAfterCrash.body.currentOwnerId, "node-a");
  assert.equal(s.bTakeover.status, 200);
  assert.deepEqual([s.bTakeover.body.nodeId, s.bTakeover.body.token], ["node-b", 2]);
  // The lease was renewed at most renewMs (1000) before the kill, so at least ~2 s of it remained.
  assert.ok(s.takeoverAfterMs >= TTL_MS - 1000 - 250, `takeover after ${s.takeoverAfterMs} ms is earlier than the lease allows`);
  assert.ok(s.takeoverAfterMs < TTL_MS * 5, `takeover took ${s.takeoverAfterMs} ms`);
});

test("the restarted node presents its old claim and the store refuses the write: 409 fenced_out", () => {
  assert.deepEqual(s.aRestartClaims, ["acme"]);
  assert.equal(s.aLateWrite.status, 409);
  assert.equal(s.aLateWrite.body.error, "fenced_out");
  assert.equal(s.aLateWrite.body.currentOwnerId, "node-b");
  assert.equal(s.aLateWrite.body.staleToken, 1);
});

test("SIGTERM releases every lease at once, so the other node takes over with no TTL wait", () => {
  assert.equal(s.bStopped.code, 0);
  assert.equal(s.bStopped.stopped.signal, "SIGTERM");
  assert.ok(s.bStopped.stopped.releasedInMs < TTL_MS, `released in ${s.bStopped.stopped.releasedInMs} ms`);
  assert.deepEqual([s.aAfterHandover.acme.status, s.aAfterHandover.acme.body.token], [200, 3]);
  assert.deepEqual([s.aAfterHandover.globex.status, s.aAfterHandover.globex.body.nodeId], [200, "node-a"]);
});

test("a node that crashes and comes back to tenants nobody took has its resumed write accepted", () => {
  assert.deepEqual(s.aResumed.claims, ["acme", "globex"]);
  assert.equal(s.aResumed.write.status, 200);
  assert.equal(s.aResumed.write.body.resumed, true);
});

test("the journal holds every accepted write in order and none of the refused ones", () => {
  assert.deepEqual(
    s.journal.entries.map((entry) => [entry.payload.step, entry.ownerId, entry.token]),
    [
      ["a-1", "node-a", 1],
      ["router-1", "node-a", 1],
      ["router-2", "node-a", 1],
      ["b-takeover", "node-b", 2],
      ["a-after-handover", "node-a", 3],
      ["a-resumed", "node-a", 3]
    ]
  );
  const seqs = s.journal.entries.map((entry) => entry.seq);
  assert.deepEqual([...seqs].sort((x, y) => x - y), seqs);
});

test("a node refuses to start without an id or a control plane (exit 2)", () => {
  const noId = spawnSync(process.execPath, [NODE_SCRIPT], { env: { PATH: process.env.PATH }, encoding: "utf8", timeout: 30_000 });
  assert.equal(noId.status, 2);
  assert.match(noId.stderr, /OMEGA_NODE_ID is required and must be unique per process/);
  // No OMEGA_STATE_DIR: the refusal must come before the node creates its default temp state dir.
  // TMPDIR points at an empty directory so any stray omega-node-* dir would show up in it.
  const tmp = tempDir("omega-cookbook-73-nostore-");
  const noStore = spawnSync(process.execPath, [NODE_SCRIPT], { env: { PATH: process.env.PATH, OMEGA_NODE_ID: "node-x", TMPDIR: tmp }, encoding: "utf8", timeout: 30_000 });
  assert.equal(noStore.status, 2);
  assert.match(noStore.stderr, /Set OMEGA_LEASE_PG \(multi-host\) or OMEGA_LEASE_SQLITE \(single host\)/);
  assert.deepEqual(readdirSync(tmp), [], "a node that refuses to start leaves no state dir behind");
});

// examples/multinode/pg-client.mjs shells out to psql. A fake psql (and a fake docker for the dev
// shim) records its argv, its PGPASSWORD and its stdin, so the test can see what another local user
// would see in the process list: the argv.
function fakePsql(name, { fail = false } = {}) {
  const dir = tempDir(`omega-cookbook-73-${name}-`);
  const log = join(dir, "calls.jsonl");
  const script = join(dir, "fake.cjs");
  writeFileSync(
    script,
    [
      'const fs = require("node:fs");',
      'const stdin = fs.readFileSync(0, "utf8");',
      `fs.appendFileSync(${JSON.stringify(log)}, JSON.stringify({ argv: process.argv.slice(2), pgpassword: process.env.PGPASSWORD ?? null, stdin }) + "\\n");`,
      fail ? 'process.stderr.write("ERROR:  relation does not exist\\n"); process.exit(3);' : 'process.stdout.write(\'[{"ok":1}]\\n\');'
    ].join("\n")
  );
  const command = join(dir, name);
  writeFileSync(command, `#!/bin/sh\nexec ${JSON.stringify(process.execPath)} ${JSON.stringify(script)} "$@"\n`);
  chmodSync(command, 0o755);
  const calls = () => (existsSync(log) ? readFileSync(log, "utf8").trim().split("\n").map((line) => JSON.parse(line)) : []);
  return { command, calls };
}

// The store's own renderSql/parseRows are not needed to see the transport; identity stand-ins keep
// the SQL recognisable in stdin.
const passthrough = { renderSql: (sql) => sql, parseRows: (output) => JSON.parse(output.trim()) };
const SECRET = "hunter2-lease-pw";
const SQL = "SELECT owner_id FROM omega_tenant_lease_leases WHERE tenant_id = 'acme'";

test("pg-client keeps the password and the SQL out of psql's argv", { skip: process.platform === "win32" }, () => {
  const psql = fakePsql("psql");
  const client = createPsqlQueryClient({ connectionString: `postgresql://omega:${SECRET}@db.internal:5432/lease?sslmode=require`, psqlCommand: psql.command, ...passthrough });
  assert.deepEqual(client.query(SQL), [{ ok: 1 }]);
  const [call] = psql.calls();
  const argv = call.argv.join(" ");
  assert.ok(!argv.includes(SECRET), `argv carries the password: ${argv}`);
  assert.ok(!argv.includes("omega_tenant_lease_leases"), `argv carries the SQL: ${argv}`);
  assert.equal(call.argv[call.argv.indexOf("--dbname") + 1], "postgresql://omega@db.internal:5432/lease?sslmode=require");
  assert.ok(call.argv.includes("ON_ERROR_STOP=1"));
  assert.equal(call.pgpassword, SECRET);
  assert.match(call.stdin, /omega_tenant_lease_leases WHERE tenant_id = 'acme'/);
});

test("pg-client lifts a key=value password too, and leaves a password-free string alone", { skip: process.platform === "win32" }, () => {
  const psql = fakePsql("psql");
  createPsqlQueryClient({ connectionString: `host=db.internal user=omega password='${SECRET} x' dbname=lease`, psqlCommand: psql.command, ...passthrough }).query(SQL);
  createPsqlQueryClient({ connectionString: "postgresql://omega@db.internal/lease", psqlCommand: psql.command, ...passthrough }).query(SQL);
  const [keyValue, noPassword] = psql.calls();
  assert.equal(keyValue.argv[keyValue.argv.indexOf("--dbname") + 1], "host=db.internal user=omega dbname=lease");
  assert.equal(keyValue.pgpassword, `${SECRET} x`);
  assert.equal(noPassword.argv[noPassword.argv.indexOf("--dbname") + 1], "postgresql://omega@db.internal/lease");
  assert.equal(noPassword.pgpassword, process.env.PGPASSWORD ?? null, "no password in the string: the ambient PGPASSWORD is untouched");
});

test("pg-client's docker shim forwards the password by name only, and a failure does not echo it", { skip: process.platform === "win32" }, () => {
  const docker = fakePsql("docker");
  createPsqlQueryClient({ connectionString: `postgres://omega:${SECRET}@pg:5432/lease`, dockerExecContainer: "omega-pg", dockerCommand: docker.command, ...passthrough }).query(SQL);
  const [call] = docker.calls();
  assert.deepEqual(call.argv.slice(0, 5), ["exec", "-i", "-e", "PGPASSWORD", "omega-pg"]);
  assert.ok(!call.argv.join(" ").includes(SECRET));
  assert.ok(!call.argv.join(" ").includes("omega_tenant_lease_leases"));
  assert.equal(call.pgpassword, SECRET, "docker exec -e PGPASSWORD reads the value from the docker CLI's environment");

  const failing = fakePsql("psql", { fail: true });
  const client = createPsqlQueryClient({ connectionString: `postgres://omega:${SECRET}@pg:5432/lease`, psqlCommand: failing.command, ...passthrough });
  assert.throws(() => client.query(SQL), (error) => {
    assert.match(error.message, /postgres query failed via psql/);
    assert.match(error.message, /relation does not exist/);
    assert.ok(!error.message.includes(SECRET), "the error carries the password");
    assert.ok(!error.message.includes("omega_tenant_lease_leases"), "the error carries the SQL");
    return true;
  });
});

test("node examples/cookbook/73-multinode-tenant-lease/index.mjs prints the drill", () => {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_VERTEX;
  const run = spawnSync(process.execPath, [fileURLToPath(new URL("./index.mjs", import.meta.url))], { env, encoding: "utf8", timeout: 90_000 });
  assert.equal(run.status, 0, run.stderr);
  assert.match(run.stdout, /^node-b asks for acme: 409 lease_held, owner node-a$/m);
  assert.match(run.stdout, /^router: acme hashes to node-b; request 1 answered by node-a in 2 hop\(s\), request 2 in 1$/m);
  assert.match(run.stdout, /^node-a restarted with claims \[acme\]; its late write: 409 fenced_out, owner node-b$/m);
  assert.match(run.stdout, /^acme journal: a-1@node-a#1 router-1@node-a#1 router-2@node-a#1 b-takeover@node-b#2 a-after-handover@node-a#3 a-resumed@node-a#3$/m);
});
