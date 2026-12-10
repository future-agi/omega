import assert from "node:assert/strict";
import { chmodSync, cpSync, mkdirSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { run } from "./extract.mjs";
import { routeManifest } from "./http/index.mjs";
import { assignSlugs, packageSlug } from "./model/ids.mjs";
import { shardText } from "./model/io.mjs";

const FIXTURE = path.join(path.dirname(fileURLToPath(import.meta.url)), "ts", "__fixtures__", "workspace");

async function quiet(fn) {
  const log = console.log;
  const err = console.error;
  const lines = [];
  console.log = (...a) => lines.push(a.join(" "));
  console.error = (...a) => lines.push(a.join(" "));
  try {
    return { code: await fn(), lines };
  } finally {
    console.log = log;
    console.error = err;
  }
}

test("package slugs and clash slugs", () => {
  assert.equal(packageSlug("@omega/core"), "omega-core");
  assert.equal(packageSlug("Agent_Learning.Kit"), "agent-learning-kit");
  const a = { name: "textPart", kind: "function" };
  const b = { name: "TextPart", kind: "interface" };
  const c = { name: "sub", kind: "variable" };
  const slugs = assignSlugs([a, b, c], new Set(["sub"]));
  assert.equal(slugs.get(b), "TextPart");
  assert.equal(slugs.get(a), "textPart-function");
  assert.equal(slugs.get(c), "sub-variable", "a symbol may not shadow a child module route");
});

test("shard files put one symbol per line", () => {
  const text = shardText({ schemaVersion: 1, source: {}, package: {}, modules: [{ id: "m" }], symbols: [{ id: "a" }, { id: "b" }] });
  assert.equal(JSON.parse(text).symbols.length, 2);
  assert.equal(text.split("\n").filter((l) => l.trim().startsWith('{"id":"')).length, 3);
});

test("write, check, drift, coverage ratchet", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ref-driver-"));
  const root = path.join(dir, "repo");
  cpSync(FIXTURE, root, { recursive: true });
  const base = ["--repo-root", root];
  assert.equal((await quiet(() => run([...base, "--check"]))).code, 1, "no manifests yet");
  assert.equal((await quiet(() => run(base))).code, 0);
  const surface = path.join(root, "docs", "api-surface");
  assert.deepEqual(readdirSync(path.join(surface, "typescript")).sort(), ["fixture-alpha.json", "fixture-beta.json"]);
  assert.equal((await quiet(() => run([...base, "--check"]))).code, 0);

  // A changed signature shows up as drift.
  const file = path.join(root, "packages", "alpha", "src", "index.ts");
  const original = readFileSync(file, "utf8");
  writeFileSync(file, original.replace("export type Id = string | number;", "export type Id = string | number | bigint;"));
  const drift = await quiet(() => run([...base, "--check"]));
  assert.equal(drift.code, 1);
  assert.ok(drift.lines.some((l) => l.includes("fixture-alpha.json is stale")));
  assert.equal((await quiet(() => run(base))).code, 0);

  // Removing a doc comment raises the undocumented count: refused unless --allow-regress.
  writeFileSync(file, readFileSync(file, "utf8").replace("/** Union of ids. */\n", ""));
  const regress = await quiet(() => run(base));
  assert.equal(regress.code, 1);
  assert.ok(regress.lines.some((l) => l.includes("undocumented exports went up")));
  assert.equal((await quiet(() => run([...base, "--allow-regress"]))).code, 0);

  // Everything is consistent again.
  assert.equal((await quiet(() => run([...base, "--check"]))).code, 0);
});

test("--commit records the given commit in a tree without .git; a short or symbolic value is refused", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ref-commit-"));
  const root = path.join(dir, "repo");
  cpSync(FIXTURE, root, { recursive: true });
  const out = path.join(dir, "out");
  const commit = "0123456789abcdef0123456789abcdef01234567";
  assert.equal((await quiet(() => run(["--repo-root", root, "--out", out, "--commit", commit]))).code, 0);
  for (const slug of ["fixture-alpha", "fixture-beta"]) {
    assert.equal(JSON.parse(readFileSync(path.join(out, "typescript", `${slug}.json`), "utf8")).source.commit, commit);
  }
  await assert.rejects(run(["--repo-root", root, "--commit", "HEAD"]), /--commit needs a full 40-hex commit/);
  await assert.rejects(run(["--repo-root", root, "--commit", commit.slice(0, 12)]), /--commit needs a full 40-hex commit/);
});

/** Runs `fn` with `python3` on PATH answering like an interpreter without griffe, and REFERENCE_PYTHON as given. */
async function withoutGriffe(referencePython, fn) {
  const bin = mkdtempSync(path.join(os.tmpdir(), "ref-fake-python-"));
  const fake = path.join(bin, "python3");
  writeFileSync(fake, "#!/bin/sh\necho \"ModuleNotFoundError: No module named 'griffe'\" >&2\nexit 1\n");
  chmodSync(fake, 0o755);
  const saved = { PATH: process.env.PATH, REFERENCE_PYTHON: process.env.REFERENCE_PYTHON };
  process.env.PATH = `${bin}${path.delimiter}${saved.PATH}`;
  if (referencePython) process.env.REFERENCE_PYTHON = referencePython === "fake" ? fake : referencePython;
  else delete process.env.REFERENCE_PYTHON;
  try {
    return await fn();
  } finally {
    process.env.PATH = saved.PATH;
    if (saved.REFERENCE_PYTHON === undefined) delete process.env.REFERENCE_PYTHON;
    else process.env.REFERENCE_PYTHON = saved.REFERENCE_PYTHON;
  }
}

test("Python extraction is not applicable without an in-repo distribution", async () => {
  const dir = mkdtempSync(path.join(os.tmpdir(), "ref-driver-py-"));
  try {
    const root = path.join(dir, "repo");
    cpSync(FIXTURE, root, { recursive: true });
    const result = await withoutGriffe("fake", () => quiet(() => run(["--repo-root", root])));
    assert.equal(result.code, 0, result.lines.join("\n"));
    const baseline = JSON.parse(readFileSync(path.join(root, "docs/api-surface/coverage-baseline.json"), "utf8")).undocumented;
    assert.ok(Object.keys(baseline).every((key) => !key.startsWith("python:")));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test("http route manifest hashes the operation shape, not its prose or source line", () => {
  const doc = (line, description) => ({
    paths: { "/api/chat": { post: { operationId: "webPostApiChat", summary: description, description, "x-omega-source": `web.ts:${line}`, responses: { 200: { description: "ok" } } } } }
  });
  const a = JSON.parse(routeManifest(doc(10, "Send a turn.")))[0];
  const moved = JSON.parse(routeManifest(doc(99, "Send a turn.")))[0];
  const reworded = JSON.parse(routeManifest(doc(10, "Send one chat turn.")))[0];
  assert.equal(a.id, "http:omega-web/POST /api/chat");
  assert.deepEqual(moved, a, "a moved handler is not an API change");
  assert.equal(reworded.signature, a.signature);
  assert.notEqual(reworded.doc, a.doc);
  assert.equal(JSON.parse(routeManifest(doc(10, undefined)))[0].documented, false);
});
