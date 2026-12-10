import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertValid } from "../cli/test-support.mjs";
import { extract, omegaDistributions } from "./extract.mjs";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const REPO = path.resolve(HERE, "..", "..", "..");
const COMMIT = "0123456789abcdef0123456789abcdef01234567";
const probe = spawnSync(process.env.REFERENCE_PYTHON || "python3", ["-I", "-c", "import griffe"], { encoding: "utf8" });
const skip = probe.status === 0 ? false : "griffe is not installed (pip install --require-hashes -r scripts/reference/python/requirements.txt, set REFERENCE_PYTHON)";

const source = { id: "fixtures", repo: "future-agi/fixtures", commit: COMMIT };
const fixtureDists = [
  { package: "kit", slug: "kit", name: "kit", searchPath: "scripts/reference/python/fixtures", source },
  { package: "fi", slug: "alpha", name: "alpha", searchPath: "scripts/reference/python/fixtures/ns-a", source },
  { package: "fi", slug: "beta", name: "beta", searchPath: "scripts/reference/python/fixtures/ns-b", source }
];

function tmp() {
  return mkdtempSync(path.join(os.tmpdir(), "ref-py-test-"));
}

test("fixtures: kinds, signatures, members, docstrings", { skip }, async () => {
  const out = tmp();
  try {
    const { shards } = await extract({ repoRoot: REPO, out, distributions: fixtureDists, commit: COMMIT });
    const kit = shards.find((s) => s.package.slug === "kit");
    assertValid(kit);
    const by = Object.fromEntries(kit.symbols.map((s) => [s.name, s]));
    assert.equal(by.ShapeError.kind, "exception");
    assert.equal(by.Shape.kind, "protocol");
    assert.equal(by.Point.kind, "dataclass");
    assert.equal(by.Priority.kind, "enum");
    assert.equal(by.Options.kind, "typed-dict");
    assert.equal(by.LIMIT.kind, "attribute");
    assert.equal(by.Circle.kind, "class");
    // Signature text keeps the real parameter syntax: positional-only marker, defaults, *args and **kwargs.
    assert.equal(by.area.signatures[0].text.text, "area(shape: Shape, /, scale: float = 1.0, *extra: int, **options: str) -> float");
    assert.equal(by.area.signatures[0].returns.doc.markdown, "The area.");
    assert.equal(by.area.signatures[0].parameters.find((p) => p.name === "scale").doc.markdown, "A multiplier.");
    assert.equal(by.area.signatures[0].throws[0].type.text, "ShapeError");
    assert.equal(by.fetch.signatures[0].async, true);
    // The Shape reference inside area's signature links to the Shape symbol.
    const ref = by.area.signatures[0].text.refs.find((r) => r.target);
    assert.equal(ref.target, by.Shape.id);
    // Members: constructor without self, property, classmethod, staticmethod, private skipped, inherited linked.
    const members = Object.fromEntries(by.Circle.members.map((m) => [m.name, m]));
    assert.equal(members.__init__.kind, "constructor");
    assert.equal(members.__init__.signatures[0].text.text, "__init__(radius: float, *, unit: str = 'm') -> None");
    assert.equal(members.diameter.kind, "property");
    assert.equal(members.unit_circle.kind, "classmethod");
    assert.equal(members.pi.kind, "staticmethod");
    assert.equal(members.pi.anchor, "static-pi");
    assert.equal(members._hidden, undefined);
    const unit = Object.fromEntries(by.Unit.members.map((m) => [m.name, m]));
    assert.equal(unit.diameter.inheritedFrom, by.Circle.id);
    assert.equal(by.Unit.extends[0].text, "Circle");
    // Dataclass fields become the constructor parameters.
    assert.equal(by.Point.signatures[0].text.text, "Point(x: float, y: float = 0.0)");
    assert.equal(by.Circle.signatures[0].text.text, "Circle(radius: float, *, unit: str = 'm')");
    assert.ok(kit.diagnostics.some((d) => d.code === "undocumented"));
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("namespace packages that share `fi` stay separate per distribution", { skip }, async () => {
  const out = tmp();
  try {
    const { shards } = await extract({ repoRoot: REPO, out, distributions: fixtureDists, commit: COMMIT });
    const alpha = shards.find((s) => s.package.slug === "alpha");
    const beta = shards.find((s) => s.package.slug === "beta");
    assert.deepEqual(alpha.symbols.map((s) => s.name), ["Alpha", "make_alpha"]);
    assert.deepEqual(beta.symbols.map((s) => s.name), ["Beta"]);
    assert.equal(alpha.symbols[0].id, "python:alpha/alpha/Alpha");
    assert.equal(alpha.symbols[0].importPaths[0], "from fi.alpha import Alpha");
  } finally {
    rmSync(out, { recursive: true, force: true });
  }
});

test("deterministic, and --check catches a changed signature or doc", { skip }, async () => {
  const [one, two] = [tmp(), tmp()];
  try {
    await extract({ repoRoot: REPO, out: one, distributions: [fixtureDists[0]], commit: COMMIT });
    await extract({ repoRoot: REPO, out: two, distributions: [{ ...fixtureDists[0], source: { ...source, commit: "f".repeat(40) } }] });
    const file = "python/kit.json";
    const a = readFileSync(path.join(one, file), "utf8");
    assert.equal(a.replaceAll(COMMIT, "f".repeat(40)), readFileSync(path.join(two, file), "utf8"));
    assert.ok(!a.includes(os.homedir()) && !/"\/Users\//.test(a), "no absolute paths");
    // Same inputs, different commit: not stale. Seeded signature and doc edits: stale.
    assert.deepEqual((await extract({ repoRoot: REPO, out: two, check: true, distributions: [fixtureDists[0]], commit: COMMIT })).stale, []);
    const shard = JSON.parse(a);
    shard.symbols.find((s) => s.name === "area").signatures[0].text.text += " # seeded";
    writeFileSync(path.join(one, file), `${JSON.stringify(shard, null, 2)}\n`);
    assert.equal((await extract({ repoRoot: REPO, out: one, check: true, distributions: [fixtureDists[0]], commit: COMMIT })).stale.length, 1);
    const docEdit = JSON.parse(a);
    docEdit.symbols[1].doc = { summary: "seeded", markdown: "seeded" };
    writeFileSync(path.join(one, file), `${JSON.stringify(docEdit, null, 2)}\n`);
    assert.equal((await extract({ repoRoot: REPO, out: one, check: true, distributions: [fixtureDists[0]], commit: COMMIT })).stale.length, 1);
  } finally {
    for (const dir of [one, two]) rmSync(dir, { recursive: true, force: true });
  }
});

test("no in-repo Python distribution is extracted by default", async () => {
  assert.deepEqual(omegaDistributions(), []);
  assert.deepEqual((await extract({ repoRoot: REPO })).shards, []);
});
