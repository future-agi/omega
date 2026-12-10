import assert from "node:assert/strict";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import test from "node:test";

import { classify, runSnippet } from "./check-snippets.mjs";

// psql diagnostics from an installed client with no server, including the three endpoint
// forms seen on the Ubuntu CI runner. These are not evidence that the SQL snippet passed.
for (const diagnostic of [
  'psql: error: connection to server at "localhost" (::1), port 5432 failed: Connection refused',
  'psql: error: connection to server at "127.0.0.1", port 5432 failed: Connection refused',
  'psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: No such file or directory',
  'psql: error: connection to server on socket "/var/run/postgresql/.s.PGSQL.5432" failed: Connection refused'
]) {
  test(`unavailable PostgreSQL service is environment: ${diagnostic}`, () => {
    const stderr = `Error: memory-pgvector: psql exited 2: ${diagnostic}\n\tIs the server running and accepting connections?\n    at runSql (memory-pgvector.js:12:3)`;
    assert.deepEqual(classify(stderr), {
      kind: "environment",
      why: "needs a live PostgreSQL service — snippet not executed"
    });
  });
}

for (const diagnostic of [
  'ERROR: syntax error at or near "SELCT"',
  'ERROR: relation "memory_records" does not exist',
  'ERROR: type "vector" does not exist',
  'ERROR: invalid input syntax for type integer: "Connection refused"',
  'ERROR: could not open extension control file "/usr/share/postgresql/extension/vector.control": No such file or directory',
  'psql: error: connection to server at "localhost" (::1), port 5432 failed: FATAL: database "omega" does not exist',
  'psql: error: connection to server at "localhost" (::1), port 5432 failed: FATAL: password authentication failed for user "omega"',
  'psql: error: connection to server at "localhost" (::1), port 5432 failed: invalid connection option',
  'psql: error: /tmp/missing-query.sql: No such file or directory',
  'TypeError: store.search is not a function',
  'Error: query returned "Connection refused" instead of a record'
]) {
  test(`PostgreSQL or snippet defect remains a defect: ${diagnostic}`, () => {
    assert.equal(classify(`Error: memory-pgvector: psql exited 2: ${diagnostic}\n`).kind, "defect");
  });
}

test("a connection diagnostic cannot hide a SQL failure in the same stderr", () => {
  const stderr = 'psql: error: connection to server at "localhost" (::1), port 5432 failed: Connection refused\nERROR: syntax error at or near "SELCT"\n';
  assert.equal(classify(stderr).kind, "defect");
});

test("the existing Node missing-client and refused-service classifications remain environment", () => {
  assert.equal(classify("Error: spawn psql ENOENT").kind, "environment");
  assert.equal(classify("Error: connect ECONNREFUSED 127.0.0.1:5432").kind, "environment");
});

test("a sign-in refusal is its own kind, never a skip, even when the refusal names a key or a missing service", () => {
  const stderr =
    "Tests must not reach a real sign-in, but this test tried to:\n  - starts the real codex CLI (/x/node_modules/.bin/codex), which can open its sign-in\n" +
    "Inject the seam instead (openBrowser, keychainRead, a stand-in codex/claude in a temp dir first on PATH, or an explicit binary path).\n" +
    "Error: OPENAI_API_KEY is not set; fetch failed\n";
  assert.deepEqual(classify(stderr, "Error: OPENAI_API_KEY is not set"), {
    kind: "sign-in",
    why: "reached a sign-in: starts the real codex CLI (/x/node_modules/.bin/codex), which can open its sign-in"
  });
});

test("end to end: a snippet that swallows a browser opener and a codex login is refused, and neither runs", async (t) => {
  const root = mkdtempSync(join(tmpdir(), "omega-memory-snippet-sign-in-"));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const log = join(root, "calls.log");
  const openers = join(root, "bin");
  const installed = join(root, "node_modules", ".bin");
  for (const [dir, name] of [[openers, "open"], [openers, "xdg-open"], [installed, "codex"]]) {
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, name), `#!/bin/sh\necho "${name} $*" >> ${JSON.stringify(log)}\nexit 0\n`);
    chmodSync(join(dir, name), 0o755);
  }
  const snippet = join(root, "snippet.ts");
  writeFileSync(
    snippet,
    'import { spawnSync } from "node:child_process";\n' +
      'for (const [command, args] of [["open", ["https://example.com/via-memory-snippet"]], ["codex", ["login"]]]) {\n' +
      '  try { spawnSync(command, args, { stdio: "ignore" }); } catch {}\n' +
      "}\n" +
      'console.log("snippet carried on");\n'
  );
  const run = await runSnippet(snippet, root, { ...process.env, PATH: [openers, installed, process.env.PATH].join(":") });
  assert.notEqual(run.code, 0, run.err);
  const verdict = classify(run.err);
  assert.equal(verdict.kind, "sign-in", run.err);
  assert.match(run.err, /opens a browser \(open https:\/\/example\.com\/via-memory-snippet\)/);
  assert.match(run.err, /starts the real codex CLI/);
  assert.equal(existsSync(log) ? readFileSync(log, "utf8") : "", "", "neither stand-in ran");
});
