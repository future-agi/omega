// load-sites.mjs: a node-executable site (process.execPath, process.argv0) outside the resolver is allowed only by a
// reviewed per-site row, matched by the module the guard reports from the chunk banner, the sha256 of the site's exact
// line, and a count. Every other node-executable site is refused as before, and a row never covers another kind.
// The rows are fi-security's approval in FISANDBOX-CORE-LOADSITE-E-ROWS-BE4F1B3B.json (route E, superseding the 75f16047 rows).
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import test from "node:test";
import * as guard from "./load-sites.mjs";

const { checkLoadSites, RESOLVER_MODULE } = guard;

const MOUNT = "packages/core/dist/sandbox-linux-mount-confinement.js";
const SANDBOX = "packages/core/dist/sandbox.js";
const RESOLVER = `// ${RESOLVER_MODULE}\nfunction importUserModule(u) { return import(u); }\n`;

// Synthetic lines shaped like the bundle's: a read-only bind of Node's directory, the probe and the bridge re-execs.
const BIND = "readOnly.push(path.dirname(process.execPath));";
const PROBE = 'probe.push(process.execPath, PROBE_SOURCE, mounts ? "1" : "");';
const BRIDGE = 'launch({ command: process.execPath, args: ["-e", BRIDGE_SOURCE, "--", String(port)] });';
const OTHER = 'readOnly.push(path.resolve(process.execPath, ".."));';

const sha256 = (line) => createHash("sha256").update(line).digest("hex");
const row = (module, line, count = 1) => ({ module, kind: "node-executable", lineSha256: sha256(line), count, source: "fixture", reason: "fixture" });

/** A bundle chunk as esbuild writes it: each inlined module's banner line, then its lines. Line 1 is the first banner. */
function chunk(...modules) {
  return `${modules.map(([module, lines]) => [`// ${module}`, ...lines].join("\n")).join("\n")}\n`;
}

/** The problems of a package holding the resolver, `chunks` (file to text) and the entry, checked with `rows`. */
function problems(chunks, rows) {
  const files = { "chunks/r.mjs": RESOLVER, ...chunks, "omega.mjs": "export {};\n" };
  const options = { shipped: Object.keys(files) };
  if (rows !== undefined) options.nodeExecutableRows = rows;
  return checkLoadSites(files, options).problems;
}

/** Today's refusal of a node-executable site, word for word. */
const refusal = (file, line, module, call = "process.execPath") =>
  `${file}:${line} (${module}): ${call} (node-executable) starts JavaScript outside ${RESOLVER_MODULE}; route it through packages/studio/src/module-scope.ts`;

test("(a) a node-executable site whose module and line sha256 match a row, within its count, passes", () => {
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND]]) }, [row(MOUNT, BIND)]), []);
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([SANDBOX, [BRIDGE]]) }, [row(SANDBOX, BRIDGE)]), []);
});

test("(b) the same module with a different line is refused with today's message", () => {
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND, OTHER]]) }, [row(MOUNT, BIND)]), [refusal("chunks/a.mjs", 3, MOUNT)]);
  // A line that differs only by a trailing space is another line.
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [`${BIND} `]]) }, [row(MOUNT, BIND)]), [refusal("chunks/a.mjs", 2, MOUNT)]);
});

test("(c) the same line in another module is refused: the match is by the banner's module, not the file", () => {
  // Two modules in one chunk file, as the bundle inlines them: BIND under sandbox.js has no row, PROBE under the mount module has.
  const text = chunk([SANDBOX, [BIND]], [MOUNT, [PROBE]]);
  assert.deepEqual(problems({ "chunks/a.mjs": text }, [row(MOUNT, BIND), row(MOUNT, PROBE)]), [refusal("chunks/a.mjs", 2, SANDBOX)]);
});

test("(d) a site past its row's count is refused: the count is per site, per row, across every file", () => {
  // A second identical line in the same module.
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND, BIND]]) }, [row(MOUNT, BIND)]), [refusal("chunks/a.mjs", 3, MOUNT)]);
  // Two sites on one line: count 1 allows one of them, count 2 both.
  const twice = "probe.push(process.execPath, process.execPath);";
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [twice]]) }, [row(MOUNT, twice)]), [refusal("chunks/a.mjs", 2, MOUNT)]);
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [twice]]) }, [row(MOUNT, twice, 2)]), []);
  // The same module in two chunk files shares one count.
  const split = { "chunks/a.mjs": chunk([MOUNT, [BIND]]), "chunks/b.mjs": chunk([MOUNT, [BIND]]) };
  assert.deepEqual(problems(split, [row(MOUNT, BIND)]), [refusal("chunks/b.mjs", 2, MOUNT)]);
});

test("(e) a module with two rows passes two matching sites, and refuses a third unmatched one", () => {
  const rows = [row(MOUNT, BIND), row(MOUNT, PROBE)];
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND, PROBE]]) }, rows), []);
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND, PROBE, OTHER]]) }, rows), [refusal("chunks/a.mjs", 4, MOUNT)]);
});

test("(f) a row never applies to another kind: a fork, a resolve or a require on its line is judged as today", () => {
  const mixed = "probe.push(process.execPath); fork(process.execPath, []); require2.resolve(spec); require(name);";
  const files = { "chunks/a.mjs": chunk([MOUNT, [mixed]]) };
  // Today's judgement: every site on the line is refused, the two node-executable ones among them.
  const today = problems(files, []);
  const others = today.filter((problem) => !problem.includes("(node-executable)"));
  assert.equal(today.length, 5, today.join("\n"));
  assert.equal(others.length, 3, others.join("\n"));
  // A row with room for more sites than the line's node-executable ones covers those two and nothing else.
  assert.deepEqual(problems(files, [row(MOUNT, mixed, 5)]), others);
  // A row naming another kind covers nothing.
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND]]) }, [{ ...row(MOUNT, BIND), kind: "module" }]), [refusal("chunks/a.mjs", 2, MOUNT)]);
});

test("(g) the default table holds exactly the three rows fi-security approved, frozen, and names its record", () => {
  const record = "FISANDBOX-CORE-LOADSITE-E-ROWS-BE4F1B3B.json";
  const recordSha256 = "aeff4e2529f1da883d293d22221ffeedffcbcb37a3a93634bc1af70f126ac213";
  // Copied from the record's text, not from the table.
  const approved = [
    {
      module: "packages/core/dist/sandbox-linux-mount-confinement.js",
      kind: "node-executable",
      lineSha256: "26cfefff17796fd4d6ed020d2a054718a709947ab0533b1c684dff03a9bcdec5",
      count: 1,
      source: "sandbox-linux-mount-confinement.ts:741 @ be4f1b3b",
      reason: "current node's path, used only by path.dirname(sandboxMountProbeCurrentNode) for a read-only bind, not an execution."
    },
    {
      module: "packages/core/dist/sandbox-linux-mount-confinement.js",
      kind: "node-executable",
      lineSha256: "9a439cd8c3419a48a62bc769d136170ca6a23835a9925cd11b6581e079798142",
      count: 1,
      source: "sandbox-linux-mount-confinement.ts:971 @ be4f1b3b",
      reason: "re-exec current node with constant LINUX_MOUNT_SOCKET_PROBE_SOURCE, fixed -e/--, via the fixed setup script."
    },
    {
      module: "packages/core/dist/sandbox.js",
      kind: "node-executable",
      lineSha256: "0308b675ed6dc54d67c7a0cc51aa08524f1afec3414a65456f88bad38650746f",
      count: 1,
      source: "sandbox.ts:958 @ be4f1b3b",
      reason: "re-exec current node with constant LINUX_EGRESS_BRIDGE_SOURCE, fixed -e/--."
    }
  ];
  const table = guard.NODE_EXECUTABLE_SITE_ROWS;
  assert.ok(Array.isArray(table), "load-sites.mjs exports NODE_EXECUTABLE_SITE_ROWS");
  assert.equal(table.length, 3);
  assert.deepEqual(table.map((entry) => ({ ...entry })), approved);
  assert.ok(Object.isFrozen(table), "the table is frozen");
  for (const entry of table) assert.ok(Object.isFrozen(entry), `${entry.source} is frozen`);
  assert.deepEqual({ ...guard.NODE_EXECUTABLE_SITE_ROWS_RECORD }, { file: record, sha256: recordSha256 });
  assert.ok(Object.isFrozen(guard.NODE_EXECUTABLE_SITE_ROWS_RECORD));
  const header = readFileSync(new URL("./load-sites.mjs", import.meta.url), "utf8");
  assert.ok(header.includes(record) && header.includes(recordSha256), "load-sites.mjs names the record file and its sha256");
});

test("a check with the default table refuses a node-executable line no approved row hashes", () => {
  assert.deepEqual(problems({ "chunks/a.mjs": chunk([MOUNT, [BIND]]) }), [refusal("chunks/a.mjs", 2, MOUNT)]);
});

test("a file only named like a row's module, with no banner, gets no row", () => {
  // Without a banner the guard reports the file itself as the module; a row is granted to a bundled module, by its banner.
  assert.deepEqual(problems({ [MOUNT]: `${BIND}\n` }, [row(MOUNT, BIND)]), [refusal(MOUNT, 1, MOUNT)]);
});

// everyRowUsed (the release paths turn it on): a reviewed row whose module the package carries must allow exactly its
// count of sites. A row that silently stopped matching (its bundled line changed under another chunk layout) is named by
// module and record source, never by line text, instead of surfacing only as a refusal with no row named.
function problemsAllUsed(chunks, rows) {
  const files = { "chunks/r.mjs": RESOLVER, ...chunks, "omega.mjs": "export {};\n" };
  return checkLoadSites(files, { shipped: Object.keys(files), nodeExecutableRows: rows, everyRowUsed: true }).problems;
}
const unused = (entry, used) =>
  `${entry.module}: the reviewed node-executable row (${entry.source}) allowed ${used} of its ${entry.count} site${entry.count === 1 ? "" : "s"}; its bundled line changed or moved, and a new line needs a new sealed fi-security record before a row names it`;

test("(h) everyRowUsed: a row whose module is carried but whose line is gone is named, with the refusal", () => {
  const rows = [row(MOUNT, BIND), row(MOUNT, PROBE)];
  assert.deepEqual(problemsAllUsed({ "chunks/a.mjs": chunk([MOUNT, [BIND, OTHER]]) }, rows),
    [refusal("chunks/a.mjs", 3, MOUNT), unused(rows[1], 0)]);
});

test("(i) everyRowUsed: rows used exactly their count pass; a row of a module the package does not carry is not named", () => {
  assert.deepEqual(problemsAllUsed({ "chunks/a.mjs": chunk([MOUNT, [BIND, PROBE]]) }, [row(MOUNT, BIND), row(MOUNT, PROBE), row(SANDBOX, BRIDGE)]), []);
  // One fewer site than the count (-1) is named; one more (+1) is refused as before. Either fails the check.
  assert.deepEqual(problemsAllUsed({ "chunks/a.mjs": chunk([MOUNT, [BIND]]) }, [row(MOUNT, BIND, 2)]), [unused(row(MOUNT, BIND, 2), 1)]);
  assert.deepEqual(problemsAllUsed({ "chunks/a.mjs": chunk([MOUNT, [BIND, BIND, BIND]]) }, [row(MOUNT, BIND, 2)]), [refusal("chunks/a.mjs", 4, MOUNT)]);
});

test("(j) everyRowUsed names no line text, and only rows of kind node-executable are counted", () => {
  const secret = 'readOnly.push(path.dirname(process.execPath)); // only-in-the-line';
  const found = problemsAllUsed({ "chunks/a.mjs": chunk([MOUNT, [OTHER]]) }, [row(MOUNT, secret), { ...row(MOUNT, BIND), kind: "module" }]);
  assert.equal(found.length, 2, found.join("\n"));
  assert.ok(found.every((problem) => !problem.includes("only-in-the-line") && !problem.includes("path.resolve")), found.join("\n"));
});

test("(k) the release paths check with everyRowUsed: the bundle, the npm stage and the guard's own command line", () => {
  for (const file of ["../../packages/cli/scripts/bundle.mjs", "./stage-npm.mjs", "./load-sites.mjs"]) {
    const text = readFileSync(new URL(file, import.meta.url), "utf8");
    // Every call, not the definition (`export function checkLoadSites(files, { shipped = ...`).
    const calls = text.split("\n").filter((line) => line.includes("checkLoadSites(") && !line.includes("function checkLoadSites("));
    assert.ok(calls.length > 0, `${file} calls checkLoadSites`);
    assert.deepEqual(calls.filter((line) => !line.includes("everyRowUsed: true")), [], file);
  }
});
