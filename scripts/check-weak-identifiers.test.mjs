import assert from "node:assert/strict";
import { test } from "node:test";
import { evaluate, validateExemptions } from "./check-weak-identifiers.mjs";
import { scanSource } from "./lib/weak-identifiers.mjs";

const scan = (source, file = "packages/x/src/a.ts") => scanSource(file, source);
const sites = (source, file) => scan(source, file).map((finding) => finding.site);

test("reports an identifier built from the clock or Math.random alone, in every syntactic shape", () => {
  const cases = [
    ["const id = `chat-${Date.now().toString(36)}`;", "`chat-${Date.now().toString(36)}`"],
    ["const k = `idem_${Date.now().toString(16)}${Math.random().toString(16).slice(2, 12)}`;", "`idem_${Date.now().toString(16)}${Math.random().toString(16).slice(2, 12)}`"],
    ["const id = 'wi-' + new Date().getTime().toString(36);", "'wi-' + new Date().getTime().toString(36)"],
    ["const x = Math.random().toString(36).slice(2, 8);", "Math.random().toString(36).slice(2, 8)"],
    ["const gen = () => `sch_${this.deps.now().toString(36)}_${n}`;", "`sch_${this.deps.now().toString(36)}_${n}`"],
    ["const name = ['run', Date.now()].join('-');", "['run', Date.now()].join('-')"],
    ["const id = `node-${Math.floor(Math.random() * 1e9)}`;", "`node-${Math.floor(Math.random() * 1e9)}`"],
    ["const id = String(Date.now()) + '-x';", "String(Date.now()) + '-x'"]
  ];
  for (const [source, expected] of cases) {
    const found = sites(source);
    assert.ok(found.includes(expected), `${source} should report ${expected}; got ${JSON.stringify(found)}`);
  }
});

test("follows a clock value stored in a variable and spliced into a string later", () => {
  const found = scan("const at = Date.now();\nerrors.forEach((e, i) => emit({ id: `img-${at}-${i}` }));");
  assert.equal(found.length, 1);
  assert.equal(found[0].site, "`img-${at}-${i}`");
  assert.deepEqual(found[0].sources, ["at = Date.now()"]);
  assert.equal(found[0].line, 2);
});

test("reports a raw clock or random number stored under an identifier-like name", () => {
  assert.deepEqual(sites("const record = { id: Date.now(), at: Date.now() };"), ["Date.now()"]);
  assert.deepEqual(sites("this.runId = Math.random();"), ["Math.random()"]);
  assert.deepEqual(sites("const requestKey = String(Date.now());"), ["String(Date.now())"]);
});

test("does not report clock values used as numbers or as plain timestamps", () => {
  const benign = [
    "const elapsed = Date.now() - started;",
    "const deadline = Date.now() + 5_000;",
    "if (Date.now() > expiresAt) stop();",
    "await sleep(base + Math.floor(Math.random() * base));",
    "const createdAt = new Date().toISOString();",
    "const stamp = { builtAt: new Date().toISOString() };",
    "log(`took ${Date.now() - started} ms`);",
    "const at = Date.now(); record({ at, until: at + ttl });"
  ];
  for (const source of benign) assert.deepEqual(sites(source), [], source);
});

test("does not report a construction that also carries a cryptographic suffix", () => {
  const safe = [
    "const token = `${process.pid}-${Date.now()}-${randomBytes(8).toString('hex')}`;",
    "const id = `run-${Date.now()}-${randomUUID()}`;",
    "const id = `x-${Date.now()}-${crypto.getRandomValues(new Uint8Array(4)).join('')}`;",
    "const id = `${createId('job')}-${Date.now()}`;"
  ];
  for (const source of safe) assert.deepEqual(sites(source), [], source);
});

test("parses TSX and plain JavaScript", () => {
  assert.equal(scan("export const A = () => <div key={`k-${Date.now()}`} />;", "packages/x/src/a.tsx").length, 1);
  assert.equal(scan("module.exports = 'tmp-' + Date.now();", "scripts/a.cjs").length, 1);
});

test("scans code a module ships as text: a page's <script> in a template and a generated app's source", () => {
  // The two shapes the base tree had: web-command.ts's chat page and the app renderer's uid().
  const page = [
    "export function renderPage(model: string): string {",
    "  return `<!doctype html>",
    "<html><head><title>${model}</title></head><body>",
    "<script>",
    "const form = document.getElementById(\"f\");",
    "const sessionId = \"web-\" + Math.random().toString(36).slice(2);",
    "</script>",
    "</body></html>`;",
    "}"
  ].join("\n");
  const found = scan(page);
  assert.equal(found.length, 1);
  assert.equal(found[0].site, "\"web-\" + Math.random().toString(36).slice(2)");
  assert.equal(found[0].kind, "embedded built string");
  assert.equal(found[0].line, 6, "the line of the site in the outer file");
  const app = "const SOURCE = 'function uid(){return Date.now().toString(36)+Math.floor(Math.random()*1e6).toString(36)}';";
  assert.deepEqual(sites(app), ["Date.now().toString(36)+Math.floor(Math.random()*1e6).toString(36)"]);
  // Embedded code with a cryptographic source, and prose that only names the clock, are not reported.
  const safePage = "const html = `<script>const id = 'web-' + crypto.getRandomValues(new Uint8Array(8)).join('');</script>`;";
  assert.deepEqual(sites(safePage), []);
  assert.deepEqual(sites("throw new Error('Deterministic: no Date.now() or Math.random() in this path.');"), []);
  assert.deepEqual(sites("const note = `took ${ms} ms; deadline is Date.now() + 5000`;"), []);
});

test("an exemption must name a known category and a reason; a stale one fails the check", () => {
  const document = {
    protocol: "omega-weak-identifier-exemptions/v1",
    outOfScope: [{ path: "rsi/", reason: "A separate research track listed for its owners." }],
    sites: [
      { file: "a.ts", site: "`t-${Date.now()}`", category: "temp-file", reason: "Written and renamed synchronously by one process." },
      { file: "a.ts", site: "`gone-${Date.now()}`", category: "temp-file", reason: "This site was removed from the file since." }
    ]
  };
  assert.deepEqual(validateExemptions(document), []);
  assert.match(validateExemptions({ ...document, sites: [{ ...document.sites[0], category: "fine" }] }).join("\n"), /category "fine"/u);
  assert.match(validateExemptions({ ...document, sites: [{ ...document.sites[0], reason: "ok" }] }).join("\n"), /reason/u);
  const findings = [
    { file: "a.ts", line: 1, sources: ["Date.now()"], kind: "built string", site: "`t-${Date.now()}`" },
    { file: "b.ts", line: 2, sources: ["Date.now()"], kind: "built string", site: "`id-${Date.now()}`" },
    { file: "rsi/c.mjs", line: 3, sources: ["Date.now()"], kind: "built string", site: "'x' + Date.now()" }
  ];
  const result = evaluate(findings, document, ["a.ts", "b.ts", "rsi/c.mjs"]);
  assert.deepEqual(result.unrecorded.map((f) => f.file), ["b.ts"]);
  assert.deepEqual(result.exempt.map((f) => f.file), ["a.ts"]);
  assert.deepEqual(result.outOfScope.map((f) => f.scope), ["rsi/"]);
  assert.deepEqual(result.staleSites.map((s) => s.site), ["`gone-${Date.now()}`"]);
  assert.deepEqual(evaluate([], document, ["a.ts"]).staleScopes.map((s) => s.path), ["rsi/"]);
});
