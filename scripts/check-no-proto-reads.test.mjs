import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { baselineFrom, compareWithBaseline, validateBaseline } from "./check-no-proto-reads.mjs";
import { createInMemoryProgram, findingKey, scannerOptions, scanSourceFile } from "./lib/proto-reads.mjs";

const config = JSON.parse(readFileSync(new URL("./no-proto-reads.config.json", import.meta.url), "utf8"));
const options = scannerOptions(config);

function scan(source) {
  const file = "/virtual/a.ts";
  const program = createInMemoryProgram({ [file]: source });
  return scanSourceFile(program, program.getSourceFile(file), options, "a.ts");
}
const summary = (source) => scan(source).map((finding) => `${finding.category} ${finding.field} ${finding.site}`);

const TYPES = `
interface Options { readonly orgId?: string; readonly ownerId?: string; readonly scope?: "org" | "agent"; readonly maxEvents?: number; readonly label: string }
interface Rule { readonly maxEvents?: number; readonly maxEventsPerKind?: number }
interface Policy { readonly rules: Partial<Record<"org" | "workspace", Rule>>; readonly includePromoted?: boolean }
interface Required { readonly orgId: string; readonly scope: "org" }
`;

test("reports a read of an optional tenancy or option field in each syntactic shape", () => {
  const found = summary(`${TYPES}
export function f(o: Options, p: Policy, kind: "org" | "workspace", limit: "maxEvents" | "maxEventsPerKind", any: any) {
  const a = o.orgId;
  const b = o?.ownerId;
  const c = o["scope"];
  const { maxEvents, scope = "agent" } = o;
  const d = "orgId" in o;
  const e = p.rules[kind];
  const g = e?.[limit];
  const h = any.workspaceId;
  const i = p.includePromoted === true;
  return [a, b, c, maxEvents, scope, d, e, g, h, i];
}`);
  assert.deepEqual(found, [
    "proto-read orgId o.orgId",
    "proto-read ownerId o?.ownerId",
    "proto-read scope o[\"scope\"]",
    "proto-destructure maxEvents maxEvents",
    "proto-destructure scope scope = \"agent\"",
    "proto-in orgId \"orgId\" in o",
    "proto-index rules p.rules[kind]",
    "proto-index maxEvents|maxEventsPerKind e?.[limit]",
    "proto-read workspaceId any.workspaceId",
    "proto-read includePromoted p.includePromoted"
  ]);
});

test("does not report a required field, an own-property guard, a null-prototype copy or a constant", () => {
  const found = summary(`${TYPES}
const NO_TENANT: Options = Object.freeze(Object.create(null));
export function f(r: Required, o: Options) {
  const a = r.orgId;
  const b = Object.hasOwn(o, "orgId") ? o.orgId : undefined;
  const c = Object.hasOwn(o, "ownerId") && o.ownerId;
  if (Object.prototype.hasOwnProperty.call(o, "scope")) { void o.scope; }
  const own: Options = Object.assign(Object.create(null), o);
  const d = own.orgId;
  const e = NO_TENANT.orgId;
  const g = { __proto__: null, ...o } as Options;
  const h = g.orgId;
  const l = o.label;
  return [a, b, c, d, e, h, l];
}`);
  assert.deepEqual(found, []);
});

test("an unguarded read next to a guarded one is still reported, and a guard on another field does not count", () => {
  const found = summary(`${TYPES}
export function f(o: Options) {
  return [Object.hasOwn(o, "orgId") ? o.ownerId : undefined, Object.hasOwn(o, "orgId") ? o.orgId : o.orgId];
}`);
  assert.deepEqual(found, ["proto-read ownerId o.ownerId", "proto-read orgId o.orgId"]);
});

test("reports assignments into plain objects in keying code, and JSON.stringify of objects there", () => {
  const found = summary(`
export function canonicalize(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(value).sort()) out[key] = value[key];
  return out;
}
export function canonicalizeOwn(value: Record<string, unknown>): Record<string, unknown> {
  const out: Record<string, unknown> = Object.create(null);
  for (const key of Object.keys(value).sort()) out[key] = value[key];
  return out;
}
export function slotKey(tenant: string | undefined, agent: { id: string }): string {
  return JSON.stringify({ tenant, agent }) + JSON.stringify(tenant ?? null);
}
export function render(value: object): string { return JSON.stringify(value); }
export function sorted(value: Record<string, unknown>) {
  return Object.keys(value).reduce((acc: Record<string, unknown>, key) => { acc[key] = value[key]; return acc; }, {});
}
export function stableSorted(value: Record<string, unknown>) {
  return Object.keys(value).reduce((acc: Record<string, unknown>, key) => { acc[key] = value[key]; return acc; }, {});
}`);
  assert.deepEqual(found, [
    "proto-canonicalize <any> out[key]",
    "json-key toJSON JSON.stringify({ tenant, agent })",
    "proto-canonicalize <any> acc[key]"
  ]);
});

test("json-key skips an error message and a primitive branch after the object branch returned", () => {
  const found = summary(`
function fail(message: string): never { throw new Error(message); }
export function assertKey(key: unknown): string {
  if (typeof key !== "string") fail(\`invalid key \${JSON.stringify(key)}\`);
  return key as string;
}
export function stableKey(value: unknown): string {
  if (Array.isArray(value)) return \`[\${value.map(stableKey).join(",")}]\`;
  if (value && typeof value === "object") {
    return Object.keys(value).sort().map((key) => JSON.stringify(key)).join(",");
  }
  return JSON.stringify(value);
}
export function objectKey(value: unknown): string {
  return JSON.stringify(value);
}`);
  assert.deepEqual(found, ["json-key toJSON JSON.stringify(value)"]);
  assert.equal(scan("export function objectKey(value: unknown): string { return JSON.stringify(value); }")[0].fn, "objectKey");
});

test("reports a write of an optional sensitive field on a plain object, not on a null-prototype one", () => {
  const found = summary(`${TYPES}
export function f(input: string) {
  const out: { orgId?: string } = {};
  out.orgId = input;
  const own: { orgId?: string } = Object.create(null);
  own.orgId = input;
  return [out, own];
}`);
  assert.deepEqual(found, ["proto-write orgId out.orgId"]);
});

test("the baseline is a multiset keyed without line numbers: a moved site still matches, a removed one is stale", () => {
  const findings = scan(`${TYPES}\nexport const f = (o: Options) => [o.orgId, o.orgId];`);
  assert.equal(findings.length, 2);
  const baseline = baselineFrom(findings.map((finding) => ({ ...finding, inventory: "PP-01" })));
  assert.deepEqual(validateBaseline(baseline), []);
  const moved = scan(`${TYPES}\n\n\nexport const f = (o: Options) => [o.orgId, o.orgId];`);
  assert.notEqual(moved[0].line, findings[0].line);
  const same = compareWithBaseline(moved, baseline);
  assert.equal(same.unrecorded.length, 0);
  assert.equal(same.stale.length, 0);
  assert.equal(same.recorded[0].inventory, "PP-01");
  const fixed = compareWithBaseline(scan(`${TYPES}\nexport const f = (o: Options) => [o.orgId, Object.hasOwn(o, "orgId") ? o.orgId : undefined];`), baseline);
  assert.equal(fixed.stale.length, 1);
  const added = compareWithBaseline(scan(`${TYPES}\nexport const f = (o: Options) => [o.orgId, o.orgId, o.ownerId];`), baseline);
  assert.deepEqual(added.unrecorded.map((finding) => finding.field), ["ownerId"]);
  assert.equal(findingKey(findings[0]), findingKey(moved[0]));
});

test("validateBaseline names a malformed document", () => {
  assert.deepEqual(validateBaseline({ protocol: "x", entries: [{ file: 1 }] }).slice(0, 2), [
    "protocol must be omega-no-proto-reads-baseline/v1", "entries[0].file must be a string"
  ]);
});

test("an untrusted required field is reported when read off a parameter, and only then", () => {
  const found = summary(`
interface Binding { readonly scope: "workspace"; readonly workspaceId?: string }
interface Doc { readonly id: string; readonly binding: Binding; readonly orgId: string }
interface Verifier { readonly id: string; readonly trustTier: "strong" | "weak" }
export function f(document: Doc, input: { readonly verifier: Verifier }, { binding: destructured }: { readonly binding: Binding }) {
  const local: Doc = { id: "d", binding: { scope: "workspace" }, orgId: "acme" };
  return [document.binding, input.verifier.trustTier, destructured, local.binding, document.orgId];
}`);
  assert.deepEqual(found, ["proto-destructure binding binding: destructured", "proto-read binding document.binding",
    "proto-read trustTier input.verifier.trustTier"]);
  assert.ok(config.untrustedRequiredFields.includes("binding"));
});

test("a project's own field list replaces the top-level one for its files", async () => {
  const { projectScannerOptions } = await import("./check-no-proto-reads.mjs");
  // Since B2.5 every package is one project with the top-level list; a project may still name its own.
  const runContext = { name: "run context", tsconfig: "packages/core/tsconfig.json", include: "^x", fields: ["userId", "orgId"] };
  const own = projectScannerOptions(config, runContext);
  assert.ok(own.fields.has("userId") && !own.fields.has("status") && !own.fields.has("url"));
  const shared = projectScannerOptions(config, config.projects[0]);
  assert.ok(shared.fields.has("status") && shared.fields.has("url"));
  const source = `interface RunInput { readonly userId?: string; readonly status?: string }
export function f(input: RunInput) { return [input.userId, input.status]; }`;
  const program = createInMemoryProgram({ "/virtual/b.ts": source });
  const fields = (options) => scanSourceFile(program, program.getSourceFile("/virtual/b.ts"), options, "b.ts").map((finding) => finding.field);
  assert.deepEqual(fields(own), ["userId"]);
  assert.deepEqual(fields(shared), ["userId", "status"]);
});

test("the connection, credential, partition and gate fields are in the config's field list", () => {
  for (const field of ["binding", "url", "endpoint", "host", "apiKey", "password", "username", "authToken", "database", "keyPrefix",
    "status", "trustTier", "independent", "inherited", "userId", "provenance", "namespace", "port",
    // P-POLL B2 verify repair (H2, H3, M2): a CORS allow-list, a signature requirement, quarantine and time-travel options.
    "allowedOrigins", "requireSignature", "includeQuarantined", "asOf"]) {
    assert.ok(config.fields.includes(field), `${field} is a configured field`);
  }
  assert.ok(!config.fields.includes("user"), "\"user\" is a scope kind; as a field it would rename every rules[scopeKind] finding");
});

// P-POLL B2.1: the per-package own-property helpers.
const OWN_FIELD_COPIES = ["packages/memory/src/internal/own-fields.ts", "packages/core/src/own-fields.ts", "packages/cli/src/own-fields.ts",
  "packages/sandbox-hosted-provider/src/own-fields.ts", "packages/studio/src/own-fields.ts"];

test("each package's own-property helper file is the same code, and the config names ownField and ownCopy", () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  const [first, ...others] = OWN_FIELD_COPIES.map(read);
  for (const [index, text] of others.entries()) assert.equal(text, first, `${OWN_FIELD_COPIES[index + 1]} equals ${OWN_FIELD_COPIES[0]}`);
  // P-POLL B2 verify repair (H4): own first, then the object's own prototypes, stopping at any realm's Object.prototype.
  assert.match(first, /export function ownField\(value: unknown, key: PropertyKey\): unknown \{\n  if \(capturedHasOwn\(value as object, key\)\) return/u);
  // P-POLL B2 close-out (ruling 57's fast path): no second read through the object. Its verify repair (H1): a Proxy is
  // read through its property descriptors (descriptorField, descriptorCopy), never through a get trap. PPOLL-DECLARED-b
  // (the repair check's LOW-6): while Object.prototype holds a Proxy trap's name the walk stops at the first Proxy prototype.
  assert.match(first, /if \(\(capturedIsProxy\(holder\) && proxyTrapsInherited\(\)\) \|\| isObjectPrototype\(holder\)\) return undefined; \/\/ [^\n]*\n    if \(capturedIsProxy\(holder\)\) proxied = true;/u);
  assert.match(first, /if \(\(capturedIsProxy\(holder\) && proxyTrapsInherited\(\)\) \|\| isObjectPrototype\(holder\)\) return false; \/\/ [^\n]*\n    if \(capturedIsProxy\(holder\)\) proxied = true;/u);
  assert.match(first, /const capturedIsProxy = utilTypes\.isProxy;/u);
  assert.match(first, /return proxied \|\| capturedIsProxy\(value\) \? descriptorField\(holder, key, value\) : \(value as Record<PropertyKey, unknown>\)\[key\];/u);
  assert.ok(config.hasOwnHelpers.includes("holdsField"), "holdsField is an own-property guard");
  assert.match(first, /return capturedIsProxy\(value\) \? descriptorCopy\(value as object\) as T : Object\.assign\(Object\.create\(null\) as T, value\);/u);
  assert.ok(config.hasOwnHelpers.includes("ownField"), "ownField is an own-property read");
  assert.ok(config.ownCopyHelpers.includes("ownCopy"), "ownCopy's result has no prototype");
  // P-POLL B2.4: ownJsonCopy (JSON.stringify input with no prototype for a toJSON) and setOwn (a write without a setter).
  assert.match(first, /export function ownJsonCopy<T>\(value: T\): T \{/u);
  // P-POLL B2 close-out: the descriptor has no prototype (a `get` or `set` on Object.prototype is not part of it).
  assert.match(first, /Object\.defineProperty\(target, key, dataDescriptor\(value, true, true, true\)\);/u);
  assert.match(first, /const descriptor = Object\.create\(null\) as PropertyDescriptor;/u);
  assert.ok(config.ownCopyHelpers.includes("ownJsonCopy"), "ownJsonCopy's objects and arrays have no prototype");
});

// Lead ruling 318 (PPOLL-DECLARED-c): @omega/memory's record writers read the tenancy ids by restrictingField's rule, from
// byte-for-byte copies of core's declared-field.ts and declared-copy.ts (core depends on memory, so memory cannot import them).
const DECLARED_FIELD_COPIES = ["packages/core/src/declared-field.ts", "packages/memory/src/internal/declared-field.ts"];
const DECLARED_COPY_COPIES = ["packages/core/src/declared-copy.ts", "packages/memory/src/internal/declared-copy.ts"];

test("PPOLL-DECLARED-c: memory's declared-field.ts and declared-copy.ts are core's, byte for byte, and import their package's own copies", () => {
  const read = (file) => readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
  for (const copies of [DECLARED_FIELD_COPIES, DECLARED_COPY_COPIES]) {
    const [first, second] = copies.map(read);
    assert.equal(second, first, `${copies[1]} equals ${copies[0]}`);
  }
  // Each imports its sibling by a relative path, so memory's copy reads memory's own-fields.ts and declared-field.ts.
  assert.match(read(DECLARED_FIELD_COPIES[0]), /^import \{ ownField \} from "\.\/own-fields\.js";$/mu);
  assert.match(read(DECLARED_COPY_COPIES[0]), /^import \{ restrictingOwnField \} from "\.\/declared-field\.js";$/mu);
  // Lead ruling 318 (Q1): a refusal names the tool when one is known, and is as before without one.
  assert.match(read(DECLARED_FIELD_COPIES[0]), /const subject = tool === undefined \? holder : `\$\{holder\} \(tool "\$\{tool\}"\)`;/u);
  // Lead ruling 365 (1): an id only a class's prototype or an Object.create base holds is refused before any getter runs.
  assert.match(read(DECLARED_FIELD_COPIES[0]), /^  if \(heldOnlyByAPrototype\(value, key\)\) throw new TypeError\(prototypeOnlyRefusal\(holder, key, tool\)\);$/mu);
});

test("P-POLL B2.4: JSON.stringify of an ownJsonCopy, a canonicalizeForEventHash result or a setOwn write is not reported", () => {
  const found = summary(`${TYPES}
declare function ownJsonCopy<T>(value: T): T;
declare function canonicalizeForEventHash(value: unknown): unknown;
declare function setOwn(target: object, key: PropertyKey, value: unknown): void;
export function stableKey(value: { a: string }, tenant: string): string {
  return JSON.stringify(ownJsonCopy(value)) + JSON.stringify(canonicalizeForEventHash(value)) + JSON.stringify([tenant]);
}
export function f(input: string) {
  const out: { orgId?: string } = {};
  setOwn(out, "orgId", input);
  return out;
}`);
  assert.deepEqual(found, ["json-key toJSON JSON.stringify([tenant])"]);
});

test("a read through ownField or off an ownCopy, frozenIdentity or operationalLessonTenancy result is not reported", () => {
  const found = summary(`${TYPES}
declare function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
declare function ownCopy<T extends object>(value: T | null | undefined): T;
declare function frozenIdentity(value: Options): Options;
declare function operationalLessonTenancy(value: Options): Options;
export function f(o: Options, p: Policy, kind: "org" | "workspace") {
  const a = ownField(o, "orgId");
  const b = ownField(o, "orgId") !== undefined ? o.orgId : undefined;
  const copy = ownCopy(o);
  const c = copy.ownerId;
  const identity = frozenIdentity(o);
  const d = identity.orgId;
  const tenancy = operationalLessonTenancy(o);
  const e = tenancy.scope;
  const rules = ownField(p, "rules");
  const g = rules === undefined ? undefined : ownField(rules, kind);
  const { scope: _scope, orgId: i } = tenancy;
  const { ownerId: j } = o;
  const h = o.ownerId;
  return [a, b, c, d, e, g, h, i, j];
}`);
  assert.deepEqual(found, ["proto-destructure ownerId ownerId: j", "proto-read ownerId o.ownerId"]);
});

// P-POLL B2.2: a baseline key must not depend on the order the type checker happened to create literal types in.
test("a proto-index label lists the key's fields in one sorted order, whatever order the checker created them in", () => {
  const body = `
interface Ids { readonly orgId?: string; readonly ownerId?: string; readonly sessionId?: string }
export function f(a: Ids) {
  for (const field of ["sessionId", "orgId", "ownerId"] as const) if (a[field]) return true;
  return false;
}`;
  const index = (source) => summary(source).filter((line) => line.startsWith("proto-index"));
  // An unrelated earlier use of "ownerId" as a literal creates its literal type first (as an ownField(x, "ownerId") call does).
  const early = `export const first = "ownerId" as const;\n`;
  assert.deepEqual(index(body), ["proto-index orgId|ownerId|sessionId a[field]"]);
  assert.deepEqual(index(early + body), ["proto-index orgId|ownerId|sessionId a[field]"]);
});

test("P-POLL B2.5 (R57-1): a regular-expression method that decides an identifier, a redaction, an option or a field is reported", () => {
  const found = scan(`${TYPES}
const SAFE_ID = /^[a-z0-9-]+$/u;
const SECRET = /sk_live_[A-Za-z0-9]+/gu;
interface Allow { readonly allow: RegExp }
declare function regExpTest(pattern: RegExp, value: string): boolean;
declare function regExpReplace(value: string, pattern: RegExp, replacement: string): string;
export function validate(id: string, text: string, options: Allow, o: Options) {
  const a = SAFE_ID.test(id);
  const b = text.replace(SECRET, "***");
  const c = options.allow.test(id);
  const d = o.orgId?.split(/,/u);
  const e = regExpTest(SAFE_ID, id);
  const f = regExpReplace(text, SECRET, "***");
  if (!/^[a-z]+$/u.test(id)) throw new Error(\`bad id \${id.replace(/\\s+/gu, " ")}\`);
  const g = text.replace(/\\s+/gu, " ");
  return [a, b, c, d, e, f, g];
}`).filter((finding) => finding.category === "regexp-decision").map((finding) => `${finding.field} ${finding.site}`);
  assert.deepEqual(found, [
    "identifier SAFE_ID.test(id)",
    "redaction text.replace(SECRET, \"***\")",
    "option options.allow.test(id)",
    "field o.orgId?.split(/,/u)"
  ]);
});

test("P-POLL B2.5: a source file outside the scan is a gap unless an exclusion names it with a reason", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { coverageGaps, validateConfig } = await import("./check-no-proto-reads.mjs");
  const root = mkdtempSync(join(tmpdir(), "npr-coverage-"));
  mkdirSync(join(root, "packages/p/src/deep"), { recursive: true });
  writeFileSync(join(root, "packages/p/package.json"), "{\"name\":\"@omega/p\"}");
  writeFileSync(join(root, "packages/p/tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"], exclude: ["src/**/*.test.ts"] }));
  for (const file of ["a.ts", "deep/new.ts", "a.test.ts", "helper.mjs"]) writeFileSync(join(root, "packages/p/src", file), "export {};\n");
  // As before B2.5: a project that lists its files. A file added later is not scanned, and nothing says so.
  const listed = { projects: [{ name: "p", tsconfig: "packages/p/tsconfig.json", files: ["packages/p/src/a.ts"] }] };
  assert.deepEqual(coverageGaps(root, listed), ["packages/p/src/a.test.ts", "packages/p/src/deep/new.ts", "packages/p/src/helper.mjs"]);
  // B2.5: the package's include covers new.ts; a test file and a file outside the tsconfig need a reasoned exclusion.
  const whole = { projects: [{ name: "p", tsconfig: "packages/p/tsconfig.json", include: "^packages/p/src/" }] };
  assert.deepEqual(coverageGaps(root, whole), ["packages/p/src/a.test.ts", "packages/p/src/helper.mjs"]);
  const reasoned = { ...whole, exclusions: [{ pattern: "\\.test\\.ts$", reason: "a test file" }, { pattern: "helper\\.mjs$", reason: "a build helper no process loads" }] };
  assert.deepEqual(coverageGaps(root, reasoned), []);
  assert.deepEqual(validateConfig({ ...whole, exclusions: [{ pattern: "x" }] }), ["exclusions[0].reason must be one line"]);
});

test("P-POLL B2.5: the repository's config leaves no source file of any package outside the scan", async () => {
  const { coverageGaps, validateConfig } = await import("./check-no-proto-reads.mjs");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("..", import.meta.url));
  assert.deepEqual(validateConfig(config), []);
  assert.deepEqual(coverageGaps(root, config), []);
});

test("Node bridge runtime modules reach the real scanner with global fields and no exemptions", async () => {
  const { exclusionFor, scanProjects } = await import("./check-no-proto-reads.mjs");
  const { fileURLToPath } = await import("node:url");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const project = config.projects.find((candidate) => candidate.tsconfig === "scripts/no-proto-reads-extra.tsconfig.json");
  assert.ok(project, "the JavaScript-enabled supplemental project is configured");
  assert.equal(project.fields, undefined, "the supplemental project uses the global scan fields");
  const files = [
    "packages/bridge-runtime-node/src/adapters/langgraph-js.ts",
    "packages/bridge-runtime-node/src/adapters/mastra.ts",
    "packages/bridge-runtime-node/src/adapters/vercel-ai.ts",
    "packages/bridge-runtime-node/src/registry.mjs",
    "packages/bridge-runtime-node/src/runtime.mjs"
  ];
  for (const file of files) {
    assert.equal(exclusionFor(config, file), undefined, `${file} has no exclusion`);
    assert.equal(project.functions?.[file], undefined, `${file} has no function filter`);
  }
  const { filesScanned } = scanProjects(root, { ...config, projects: [project] });
  assert.deepEqual(files.filter((file) => !filesScanned.includes(file)), [], "all runtime modules reach the real scanner");
});

test("P-POLL B2.5: a baseline entry in a security-gate file needs a one-line reason", () => {
  const gated = { securityGateFiles: [{ pattern: "^packages/memory/src/", gate: "tenancy" }] };
  const entry = { file: "packages/memory/src/a.ts", fn: "f", category: "proto-read", field: "orgId", site: "o.orgId", inventory: null };
  assert.deepEqual(validateBaseline({ protocol: "omega-no-proto-reads-baseline/v1", entries: [entry] }, gated),
    ["entries[0] (packages/memory/src/a.ts f orgId) is in a security-gate file and needs a one-line reason"]);
  assert.deepEqual(validateBaseline({ protocol: "omega-no-proto-reads-baseline/v1", entries: [{ ...entry, reason: "reviewed" }] }, gated), []);
  assert.deepEqual(validateBaseline({ protocol: "omega-no-proto-reads-baseline/v1", entries: [{ ...entry, file: "packages/x/src/a.ts" }] }, gated), []);
});

test("P-POLL B2.5: each own-fields.ts copy defines the regular-expression helpers the config names", () => {
  for (const file of OWN_FIELD_COPIES) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), "utf8");
    for (const helper of config.regExpHelpers) assert.match(text, new RegExp(`export function ${helper}\\(`, "u"), `${file} ${helper}`);
  }
});

test("P-POLL B2 verify repair (H6(d)): a JavaScript or TypeScript file a package ships outside src/ is scanned or excluded with a reason", async () => {
  const { mkdtempSync, mkdirSync, writeFileSync } = await import("node:fs");
  const { tmpdir } = await import("node:os");
  const { join } = await import("node:path");
  const { coverageGaps, shippedFilesOutsideSource } = await import("./check-no-proto-reads.mjs");
  const root = mkdtempSync(join(tmpdir(), "npr-shipped-"));
  for (const dir of ["packages/p/src", "packages/p/dist", "packages/p/tools", "packages/p/bin", "packages/p/schema"]) mkdirSync(join(root, dir), { recursive: true });
  writeFileSync(join(root, "packages/p/package.json"), JSON.stringify({ name: "@omega/p", files: ["src", "dist", "tools", "schema", "README.md", "lib/*.mjs"], bin: { p: "bin/p.mjs" } }));
  writeFileSync(join(root, "packages/p/tsconfig.json"), JSON.stringify({ include: ["src/**/*.ts"] }));
  for (const file of ["src/a.ts", "dist/a.js", "dist/a.d.ts", "tools/run.mjs", "bin/p.mjs", "schema/s.json", "unshipped.mjs"]) writeFileSync(join(root, "packages/p", file), "export {};\n");
  assert.deepEqual(shippedFilesOutsideSource(root, "p").sort(), ["packages/p/bin/p.mjs", "packages/p/lib/*.mjs", "packages/p/tools/run.mjs"]);
  const whole = { projects: [{ name: "p", tsconfig: "packages/p/tsconfig.json", include: "^packages/p/src/" }] };
  assert.deepEqual(coverageGaps(root, whole), ["packages/p/bin/p.mjs", "packages/p/lib/*.mjs", "packages/p/tools/run.mjs"]);
  const reasoned = { ...whole, exclusions: [{ pattern: "^packages/p/(?:bin|tools|lib)/", reason: "scripts the package runs as their own processes" }] };
  assert.deepEqual(coverageGaps(root, reasoned), []);
});

test("P-POLL B2 verify repair (H6(c)): every file the fixture exclusion names is outside its package's tsconfig and imported by no source", async () => {
  const { coverageGaps, exclusionFor, workspaceSourceFiles } = await import("./check-no-proto-reads.mjs");
  const { projectFileNames } = await import("./lib/proto-reads.mjs");
  const { existsSync } = await import("node:fs");
  const { fileURLToPath } = await import("node:url");
  const { relative, resolve } = await import("node:path");
  const root = fileURLToPath(new URL("..", import.meta.url));
  const fixtureRule = config.exclusions.find((entry) => entry.pattern.includes("fixture|child|test-support"));
  assert.ok(fixtureRule !== undefined, "the config has the fixture exclusion");
  const files = workspaceSourceFiles(root);
  const named = files.filter((file) => exclusionFor(config, file)?.pattern === fixtureRule.pattern);
  assert.ok(named.length > 0);
  const sourceTexts = files.filter((file) => exclusionFor(config, file) === undefined).map((file) => [file, readFileSync(resolve(root, file), "utf8")]);
  const programs = new Map();
  for (const file of named) {
    const pkg = file.split("/").slice(0, 2).join("/");
    if (!programs.has(pkg)) {
      const tsconfig = resolve(root, pkg, "tsconfig.json");
      programs.set(pkg, existsSync(tsconfig) ? new Set(projectFileNames(tsconfig).fileNames.map((name) => relative(root, name))) : new Set());
    }
    assert.ok(!programs.get(pkg).has(file), `${file} is in its package's tsconfig, so the exclusion's reason does not hold`);
    const specifier = `/${file.split("/").pop().replace(/\.ts$/u, ".js")}"`;
    for (const [source, text] of sourceTexts) assert.ok(!text.includes(specifier), `${source} imports ${file}`);
  }
  // The three sandbox-hosted-provider fakes ship in its tsconfig and its public ./testing subpath: they are scanned.
  for (const fake of ["fake-daytona", "fake-e2b", "fake-jail"]) {
    assert.equal(exclusionFor(config, `packages/sandbox-hosted-provider/src/${fake}.fixture.ts`), undefined, `${fake} is scanned`);
  }
  assert.deepEqual(coverageGaps(root, config), []);
});

test("P-POLL B2 verify repair (H3): the work queue, MCP transports, process tree, promotion engine, society plane and pairing are gate files", async () => {
  const { securityGateOf } = await import("./check-no-proto-reads.mjs");
  for (const file of ["packages/core/src/harness-os/process-queue/queue.ts", "packages/core/src/mcp-server-transports.ts", "packages/core/src/mcp-server.ts",
    "packages/core/src/harness-os/process/tree.ts", "packages/core/src/harness-os/process/kernel.ts", "packages/core/src/harness-os/promotion/engine.ts",
    "packages/core/src/society-capability-plane.ts", "packages/cli/src/chat/pair-login.ts"]) {
    assert.ok(securityGateOf(config, file) !== undefined, `${file} is a security-gate file`);
  }
});

test("PPOLL-SANDBOX: the sandboxes, the harness sandbox and machine providers, their request helpers, the confinement plan and the command-approval grading are gate files", async () => {
  const { securityGateOf } = await import("./check-no-proto-reads.mjs");
  for (const file of ["packages/core/src/sandbox.ts", "packages/core/src/sandbox-request.ts", "packages/core/src/sandbox-shell-confinement.ts",
    "packages/core/src/sandbox-kernel-rules.ts", "packages/core/src/worker-command-approval.ts", "packages/core/src/harness-os/sandbox/exec.ts",
    "packages/core/src/harness-os/sandbox/local-provider.ts", "packages/core/src/harness-os/sandbox-docker/provider.ts",
    "packages/core/src/harness-os/sandbox-docker/container-exec.ts", "packages/core/src/harness-os/managed/agent-loop/sandbox-adapter.ts",
    "packages/core/src/sandbox-remote.ts", "packages/core/src/harness-os/machine/machine-exec-provider.ts",
    "packages/core/src/harness-os/machine/machine-exec-command.ts"]) {
    assert.ok(securityGateOf(config, file) !== undefined, `${file} is a security-gate file`);
  }
});

test("PPOLL-SANDBOX-b: a sandbox gate file counts a command request's fields, off a request-typed receiver only", async () => {
  const { fileScannerOptions, validateConfig } = await import("./check-no-proto-reads.mjs");
  const core = config.projects.find((project) => project.name === "@omega/core");
  const hosted = config.projects.find((project) => project.name === "@omega/sandbox-hosted-provider");
  const requestFields = ["args", "cwd", "env", "envPassthrough", "maxOutputBytes", "onStderrChunk", "onStdoutChunk", "signal", "stdin", "timeoutMs"];
  for (const entry of config.gateFileFields.filter((candidate) => candidate.receiverTypes.includes("SandboxRunCommand"))) assert.deepEqual([...entry.fields].sort(), requestFields, entry.pattern);
  assert.deepEqual(validateConfig(config), []);
  const source = `interface SandboxRunCommand { readonly command: string; readonly stdin?: string; readonly env?: Record<string, string> }
interface Other { readonly stdin?: string }
declare function ownRunCommand(command: SandboxRunCommand): SandboxRunCommand;
export function run(command: SandboxRunCommand, other: Other) { return [command.stdin, other.stdin, command.env]; }
export function copied(command: SandboxRunCommand) { command = ownRunCommand(command); return command.stdin; }
export function before(command: SandboxRunCommand) { const early = command.stdin; command = ownRunCommand(command); return [early, command.stdin]; }
export function reassignedAgain(command: SandboxRunCommand, next: SandboxRunCommand) { command = ownRunCommand(command); if (next.stdin) command = next; return command.stdin; }`;
  const program = createInMemoryProgram({ "/virtual/s.ts": source });
  const sites = (options) => scanSourceFile(program, program.getSourceFile("/virtual/s.ts"), options, "s.ts").map((finding) => `${finding.fn} ${finding.site}`);
  // In a sandbox gate file: the request's optional fields count, the same name on another type does not, a read after
  // the parameter is reassigned to its own copy does not, and a read before it, or with another assignment, does.
  for (const [project, file] of [[core, "packages/core/src/sandbox.ts"], [core, "packages/core/src/harness-os/sandbox/exec.ts"], [hosted, "packages/sandbox-hosted-provider/src/sandbox.ts"]]) {
    assert.deepEqual(sites(fileScannerOptions(config, project, file)), [
      "run command.stdin", "run command.env", "before command.stdin", "reassignedAgain next.stdin", "reassignedAgain command.stdin"
    ], file);
  }
  // Anywhere else the request fields are not scanned fields.
  assert.deepEqual(sites(fileScannerOptions(config, core, "packages/core/src/runtime.ts")), []);
});

test("PPOLL-SANDBOX-b: the hosted provider's files and every sandbox gate file PPOLL-SANDBOX fixed are gate files whose request fields are scanned", async () => {
  const { fileScannerOptions, securityGateOf } = await import("./check-no-proto-reads.mjs");
  const core = config.projects.find((project) => project.name === "@omega/core");
  const hosted = config.projects.find((project) => project.name === "@omega/sandbox-hosted-provider");
  const coreFiles = ["sandbox.ts", "sandbox-request.ts", "sandbox-remote.ts", "sandbox-shell-confinement.ts", "sandbox-kernel-rules.ts",
    "worker-command-approval.ts", "harness-os/sandbox/exec.ts", "harness-os/sandbox/local-provider.ts", "harness-os/sandbox/types.ts",
    "harness-os/sandbox-docker/provider.ts", "harness-os/sandbox-docker/container-exec.ts", "harness-os/sandbox-docker/run-args.ts",
    "harness-os/sandbox-docker/service-args.ts", "harness-os/sandbox-docker/types.ts", "harness-os/managed/agent-loop/sandbox-adapter.ts",
    "harness-os/managed/agent-loop/workspace-artifacts/harvest.ts", "harness-os/machine/machine-exec-provider.ts",
    "harness-os/machine/machine-exec-command.ts"].map((file) => `packages/core/src/${file}`);
  const hostedFiles = ["sandbox.ts", "provider.ts", "backend.ts", "http.ts", "daytona.ts", "e2b.ts", "e2b-connect.ts", "register.ts", "shell.ts",
    "files.ts", "errors.ts", "own-request.ts", "own-fields.ts"].map((file) => `packages/sandbox-hosted-provider/src/${file}`);
  for (const [project, files] of [[core, coreFiles], [hosted, hostedFiles]]) {
    for (const file of files) {
      assert.ok(securityGateOf(config, file) !== undefined, `${file} is a security-gate file`);
      assert.ok(fileScannerOptions(config, project, file).typedFields.has("stdin"), `${file} counts a command request's stdin`);
    }
  }
  // The hosted provider's request copies are null-prototype results the scan honours.
  for (const helper of ["ownRunCommand", "ownExecInput", "ownOptionCopy", "ownEnvironmentMap", "childEnvironment"]) assert.ok(config.ownCopyHelpers.includes(helper), helper);
});

test("PPOLL-RUNTIME-OPTS: runtime.ts and framework.ts count the runtime's approval and guardrail options, runAgent's run and providerFromModel, an agent's guardrailChecks and approveHandoff, off an options-typed receiver only", async () => {
  const { fileScannerOptions, validateConfig } = await import("./check-no-proto-reads.mjs");
  const core = config.projects.find((project) => project.name === "@omega/core");
  const optionFields = ["approvalRequired", "approvalRiskThreshold", "approveHandoff", "approveTool", "guardrailChecks", "preActionAuthorizer", "providerFromModel", "run", "syscallPrincipal", "syscallTable", "unannotatedTools"];
  const entry = config.gateFileFields.find((candidate) => candidate.fields.includes("approveTool"));
  assert.deepEqual([...entry.fields].sort(), optionFields);
  assert.deepEqual(validateConfig(config), []);
  for (const file of ["packages/core/src/runtime.ts", "packages/core/src/framework.ts"]) {
    const typed = fileScannerOptions(config, core, file).typedFields;
    for (const field of optionFields) assert.ok(typed.has(field), `${file} counts ${field}`);
  }
  // The MCP tool server's options of the same names count only off its own options type (PPOLL-RUNTIME-OPTS-b), and the
  // permission guard's file does not count approveTool at all.
  assert.deepEqual([...fileScannerOptions(config, core, "packages/core/src/mcp-server.ts").typedFields.get("approveTool")], ["McpToolServerOptions"]);
  assert.equal(fileScannerOptions(config, core, "packages/core/src/permissions.ts").typedFields.has("approveTool"), false);
  const source = `type Handler = (request: unknown) => unknown;
interface OmegaRuntimeOptions { readonly approveTool?: Handler; readonly approvalRiskThreshold?: "high" | "critical"; readonly approvalRequired?: Handler;
  readonly unannotatedTools?: "allow" | "ask"; readonly preActionAuthorizer?: Handler; readonly syscallTable?: object; readonly syscallPrincipal?: object; readonly maxTurns?: number;
  readonly guardrailChecks?: readonly object[] }
interface OmegaAppOptions extends OmegaRuntimeOptions { readonly agents?: readonly string[] }
interface OmegaAppRunOptions { readonly approveHandoff?: Handler; readonly maxHandoffs?: number }
interface RunAgentOptions extends OmegaAppOptions { readonly run?: OmegaAppRunOptions; readonly providerFromModel?: Handler }
interface OmegaAgent { readonly id: string; readonly guardrailChecks?: readonly object[] }
interface McpToolServerOptions { readonly approveTool?: Handler; readonly approvalRiskThreshold?: "high" | "critical" }
declare function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
export function plain(options: OmegaRuntimeOptions) {
  return [options.approveTool, options.approvalRiskThreshold ?? "high", options.approvalRequired, options.unannotatedTools ?? "allow",
    options.preActionAuthorizer, options.syscallTable, options.syscallPrincipal, options.maxTurns];
}
export function app(options: OmegaAppOptions, run: OmegaAppRunOptions | undefined) { const { approveTool } = options; return [approveTool, run?.approveHandoff]; }
export function agentRun(options: RunAgentOptions, registered: OmegaAgent) { const { run, providerFromModel } = options; return [run, providerFromModel, options.guardrailChecks, registered.guardrailChecks ?? [], registered.id]; }
export function own(options: OmegaRuntimeOptions, run: OmegaAppRunOptions) { return [ownField(options, "approveTool"), ownField(options, "approvalRiskThreshold"), ownField(run, "approveHandoff")]; }
export function server(options: McpToolServerOptions) { return [options.approveTool, options.approvalRiskThreshold]; }`;
  const program = createInMemoryProgram({ "/virtual/r.ts": source });
  const sites = (file) => scanSourceFile(program, program.getSourceFile("/virtual/r.ts"), fileScannerOptions(config, core, file), "r.ts")
    .map((finding) => `${finding.category} ${finding.fn} ${finding.site}`);
  // In runtime.ts and framework.ts each option read by plain access is a finding (a destructure too); ownField is not,
  // nor maxTurns, nor the same names on the MCP tool server's options type.
  const expected = [
    "proto-read plain options.approveTool", "proto-read plain options.approvalRiskThreshold", "proto-read plain options.approvalRequired",
    "proto-read plain options.unannotatedTools", "proto-read plain options.preActionAuthorizer", "proto-read plain options.syscallTable",
    "proto-read plain options.syscallPrincipal", "proto-destructure app approveTool", "proto-read app run?.approveHandoff",
    "proto-destructure agentRun run", "proto-destructure agentRun providerFromModel", "proto-read agentRun options.guardrailChecks",
    "proto-read agentRun registered.guardrailChecks"
  ];
  for (const file of ["packages/core/src/runtime.ts", "packages/core/src/framework.ts"]) assert.deepEqual(sites(file), expected, file);
  // In mcp-server.ts only the MCP tool server's own options count (PPOLL-RUNTIME-OPTS-b); the runtime's are not scanned there.
  assert.deepEqual(sites("packages/core/src/mcp-server.ts"), ["proto-read server options.approveTool", "proto-read server options.approvalRiskThreshold"]);
});

test("PPOLL-RUNTIME-OPTS verify repair (HIGH-2): guardrails.ts, framework.ts and workflow-guardrails.ts count a check's stages, an agent() item's check and stages and a carried agent's guardrailChecks, off those types only", async () => {
  const { fileScannerOptions, validateConfig } = await import("./check-no-proto-reads.mjs");
  const core = config.projects.find((project) => project.name === "@omega/core");
  const entry = config.gateFileFields.find((candidate) => candidate.fields.includes("stages"));
  assert.deepEqual([...entry.fields].sort(), ["check", "guardrailChecks", "stages"]);
  assert.deepEqual([...entry.receiverTypes].sort(), ["CarriedAgent", "DefineAgentGuardrail", "GuardrailCheck"]);
  assert.deepEqual(validateConfig(config), []);
  const source = `interface GuardrailCheck { readonly id: string; readonly stages?: readonly string[]; readonly check: () => unknown }
interface DefineAgentGuardrail { readonly id: string; readonly check?: () => unknown; readonly stages?: readonly string[] }
interface CarriedAgent { readonly guardrailChecks?: readonly GuardrailCheck[] }
interface Other { readonly stages?: readonly string[]; readonly check?: () => unknown }
declare function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
export function plain(check: GuardrailCheck, item: DefineAgentGuardrail, carried: CarriedAgent, other: Other) {
  return [check.stages ?? [], check.check, item.check, item.stages, carried.guardrailChecks, other.stages, other.check];
}
export function own(check: GuardrailCheck, item: DefineAgentGuardrail, carried: CarriedAgent) { return [ownField(check, "stages"), ownField(item, "check"), ownField(carried, "guardrailChecks")]; }`;
  const program = createInMemoryProgram({ "/virtual/g.ts": source });
  const sites = (file) => scanSourceFile(program, program.getSourceFile("/virtual/g.ts"), fileScannerOptions(config, core, file), "g.ts")
    .map((finding) => `${finding.category} ${finding.fn} ${finding.site}`);
  // A check's required check function is not a finding, nor ownField, nor the same names on another type.
  const expected = ["proto-read plain check.stages", "proto-read plain item.check", "proto-read plain item.stages", "proto-read plain carried.guardrailChecks"];
  for (const file of ["packages/core/src/guardrails.ts", "packages/core/src/framework.ts", "packages/core/src/workflow-guardrails.ts"]) assert.deepEqual(sites(file), expected, file);
  assert.deepEqual(sites("packages/core/src/runtime.ts"), []);
  assert.deepEqual(sites("packages/core/src/mcp-server.ts"), []);
});

test("PPOLL-RUNTIME-OPTS: the config names each top-level key once (a clean merge of two gateFileFields blocks would leave two, and JSON.parse keeps only the last)", () => {
  const text = readFileSync(new URL("./no-proto-reads.config.json", import.meta.url), "utf8");
  const keys = [...text.matchAll(/^ {2}"([^"]+)":/gmu)].map((match) => match[1]);
  assert.deepEqual(keys.filter((key, index) => keys.indexOf(key) !== index), []);
  assert.deepEqual(keys, Object.keys(config));
});

test("PPOLL-RUNTIME-OPTS-b: the DATA fields that allow or decide an action count in their own files, off their own types only", async () => {
  const { fileScannerOptions, validateConfig } = await import("./check-no-proto-reads.mjs");
  assert.deepEqual(validateConfig(config), []);
  const project = (name) => config.projects.find((candidate) => candidate.name === name);
  const source = `type Handler = (request: unknown) => unknown;
interface OmegaRuntimeRunOptions { readonly strictToolAllowlist?: boolean; readonly maxTurns?: number }
interface OmegaRuntimeOptions { readonly validateToolInput?: boolean }
interface OmegaAppOptions extends OmegaRuntimeOptions { readonly controller?: OmegaAppControllerOptions }
interface OmegaAppControllerOptions { readonly approvalMode?: string; readonly resolvedRuntime?: object; readonly organProfileId?: string }
interface OmegaPreActionDecision { readonly allowed: boolean; readonly reason?: string; readonly leaseId?: string }
interface DefaultDenyPreActionAuthorizerOptions { readonly trustedTools?: readonly string[]; readonly allow?: Handler; readonly leaseIdFor?: Handler }
interface BuiltInGuardrailCheckOptions { readonly action?: "block" | "redact" }
interface InstructionsLeakCheckOptions { readonly minWords?: number; readonly message?: string }
interface ToolPermissionEnforcementOptions { readonly mode?: string; readonly approvalRiskThreshold?: string; readonly reason?: string; readonly metadata?: object; readonly pendingReason?: string }
interface McpToolServerOptions { readonly approveTool?: Handler; readonly approvalRiskThreshold?: string; readonly unannotatedTools?: string; readonly name?: string }
interface DefineAgentOptions { readonly name: string; readonly handoffs?: readonly string[]; readonly sandbox?: string; readonly memory?: boolean; readonly learning?: boolean; readonly model?: string }
interface ChatOmegaRuntimeOptions { readonly approveTool: Handler; readonly approvalRequired?: Handler; readonly trace?: object }
interface BuildGovernanceOptions { readonly approveTool?: Handler; readonly auditDir?: string }
interface Other { readonly strictToolAllowlist?: boolean; readonly validateToolInput?: boolean; readonly approvalMode?: string; readonly reason?: string; readonly trustedTools?: readonly string[];
  readonly action?: string; readonly minWords?: number; readonly mode?: string; readonly approveTool?: Handler; readonly unannotatedTools?: string; readonly handoffs?: readonly string[];
  readonly sandbox?: string; readonly memory?: boolean; readonly learning?: boolean; readonly approvalRequired?: Handler; readonly controller?: object }
declare function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
export function run(options: OmegaRuntimeRunOptions, runtime: OmegaRuntimeOptions, app: OmegaAppOptions) { return [options.strictToolAllowlist, options.maxTurns, runtime.validateToolInput, app.controller, ownField(options, "strictToolAllowlist")]; }
export function receipt(controller: OmegaAppControllerOptions) { return [controller.approvalMode, controller.resolvedRuntime, controller.organProfileId, ownField(controller, "approvalMode")]; }
export function decision(answer: OmegaPreActionDecision, options: DefaultDenyPreActionAuthorizerOptions) { return [answer.allowed, answer.reason, answer.leaseId, options.trustedTools, options.allow, options.leaseIdFor, ownField(answer, "reason")]; }
export function checks(builtIn: BuiltInGuardrailCheckOptions, leak: InstructionsLeakCheckOptions) { return [builtIn.action, leak.minWords, leak.message, ownField(builtIn, "action")]; }
export function guard(options: ToolPermissionEnforcementOptions) { return [options.mode, options.approvalRiskThreshold, options.reason, options.metadata, options.pendingReason, ownField(options, "mode")]; }
export function server(options: McpToolServerOptions) { return [options.approveTool, options.approvalRiskThreshold, options.unannotatedTools, options.name, ownField(options, "approveTool")]; }
export function define(options: DefineAgentOptions) { return [options.handoffs, options.sandbox, options.memory, options.learning, options.model, ownField(options, "sandbox")]; }
export function chat(options: ChatOmegaRuntimeOptions) { return [options.approveTool, options.approvalRequired, options.trace, ownField(options, "approvalRequired")]; }
export function governance(options: BuildGovernanceOptions) { return [options.approveTool, options.auditDir]; }
export function other(value: Other) { return [value.strictToolAllowlist, value.validateToolInput, value.approvalMode, value.reason, value.trustedTools, value.action, value.minWords, value.mode,
  value.approveTool, value.unannotatedTools, value.handoffs, value.sandbox, value.memory, value.learning, value.approvalRequired, value.controller]; }`;
  const program = createInMemoryProgram({ "/virtual/b.ts": source });
  const sites = (name, file) => scanSourceFile(program, program.getSourceFile("/virtual/b.ts"), fileScannerOptions(config, project(name), file), "b.ts")
    .map((finding) => `${finding.fn} ${finding.site}`);
  // Each file counts only its own entries' fields off their own types: a plain read is a finding, ownField is not, nor an
  // unlisted field (maxTurns, organProfileId, leaseIdFor, message, name, model, trace, auditDir), nor the same names on
  // another type. Ruling 367 includes required allowed/approveTool in their own gate files and receiver types.
  const expected = {
    "packages/core/src/runtime.ts": ["run options.strictToolAllowlist", "run runtime.validateToolInput", "run app.controller"],
    "packages/core/src/runtime-gate-options.ts": ["run options.strictToolAllowlist", "run runtime.validateToolInput", "run app.controller"],
    "packages/core/src/canonical-agent-controller.ts": ["receipt controller.approvalMode", "receipt controller.resolvedRuntime"],
    "packages/core/src/framework.ts": ["run options.strictToolAllowlist", "run runtime.validateToolInput", "run app.controller", "receipt controller.approvalMode",
      "receipt controller.resolvedRuntime", "define options.handoffs", "define options.sandbox", "define options.memory", "define options.learning"],
    "packages/core/src/pre-action-authorization.ts": ["decision answer.allowed", "decision answer.reason", "decision answer.leaseId", "decision options.trustedTools", "decision options.allow"],
    "packages/core/src/guardrails.ts": ["checks builtIn.action", "checks leak.minWords"],
    "packages/core/src/permissions.ts": ["guard options.mode", "guard options.approvalRiskThreshold", "guard options.reason", "guard options.metadata", "guard options.pendingReason"],
    "packages/core/src/mcp-server.ts": ["server options.approveTool", "server options.approvalRiskThreshold", "server options.unannotatedTools"]
  };
  for (const [file, sitesThere] of Object.entries(expected)) assert.deepEqual(sites("@omega/core", file), sitesThere, file);
  assert.deepEqual(sites("@omega/cli", "packages/cli/src/chat/omega-runtime.ts"), ["chat options.approveTool", "chat options.approvalRequired"]);
  assert.deepEqual(sites("@omega/agent-harness", "packages/agent-harness/src/agent/governance.ts"), ["governance options.approveTool"]);
  // Another file of the same package counts none of them.
  assert.deepEqual(sites("@omega/core", "packages/core/src/workflow.ts"), []);
  assert.deepEqual(sites("@omega/cli", "packages/cli/src/chat/chat-command.ts"), []);
});

test("ruling 367: required gate reads include callback results and destructures without widening other types or files", async () => {
  const { fileScannerOptions, validateConfig } = await import("./check-no-proto-reads.mjs");
  assert.deepEqual(config.untrustedRequiredFields, ["binding", "provenance", "trustTier", "independent"]);
  for (const [projectName, file, type, field] of [
    ["@omega/core", "packages/core/src/pre-action-authorization.ts", "OmegaPreActionDecision", "allowed"],
    ["@omega/cli", "packages/cli/src/chat/omega-runtime.ts", "ChatOmegaRuntimeOptions", "approveTool"]
  ]) {
    const source = `interface ${type} { readonly ${field}: boolean; readonly unrelated: boolean }
interface Other { readonly ${field}: boolean }
declare function returned(): ${type};
declare function ownField<T extends object, K extends keyof T>(value: T, key: K): T[K] | undefined;
export function direct(value: ${type}) { return [value.${field}, value["${field}"], value?.${field}]; }
export function callback() { const value = returned(); return value.${field}; }
export function destructure(value: ${type}) { const { ${field} } = value; return ${field}; }
export function parameter({ ${field} }: ${type}) { return ${field}; }
export function safe(value: ${type}, other: Other) {
  const copy = Object.assign(Object.create(null), value);
  return [ownField(value, "${field}"), Object.hasOwn(value, "${field}") ? value.${field} : undefined,
    copy.${field}, value.unrelated, other.${field}];
}`;
    const program = createInMemoryProgram({ "/virtual/required.ts": source });
    const project = config.projects.find((candidate) => candidate.name === projectName);
    const scan = (path) => scanSourceFile(program, program.getSourceFile("/virtual/required.ts"), fileScannerOptions(config, project, path), "required.ts");
    const findings = scan(file);
    assert.deepEqual(findings.map((item) => `${item.category} ${item.fn} ${item.site}`), [
      `proto-read direct value.${field}`, `proto-read direct value["${field}"]`, `proto-read direct value?.${field}`,
      `proto-read callback value.${field}`, `proto-destructure destructure ${field}`, `proto-destructure parameter ${field}`
    ], file);
    assert.ok(findings.every((item) => item.ownership === "required-input"));
    assert.deepEqual(scan("packages/core/src/workflow.ts"), []);
    const entry = config.gateFileFields.find((candidate) => candidate.requiredFields?.includes(field));
    assert.deepEqual(entry.requiredFields, [field]);
    assert.ok(validateConfig({ ...config, gateFileFields: [{ ...entry, requiredFields: ["notListed"] }] })
      .some((problem) => problem.includes("requiredFields must name a subset")));
  }
});

test("PPOLL-RUNTIME-OPTS-b: no-proto-reads.config.json names no JSON key twice in one object, at any level (JSON.parse would keep only the last)", async () => {
  const { duplicateJsonKeys } = await import("./lib/json-duplicate-keys.mjs");
  const text = readFileSync(new URL("./no-proto-reads.config.json", import.meta.url), "utf8");
  assert.deepEqual(duplicateJsonKeys(text), []);
  // Red on what a clean merge of two branches that each add a gateFileFields block leaves, and on a nested repeat.
  const merged = text.replace(/\n {2}"gateFileFields": \[/u, '\n  "gateFileFields": [],\n  "gateFileFields": [');
  assert.notEqual(merged, text);
  assert.equal(Object.keys(JSON.parse(merged)).filter((key) => key === "gateFileFields").length, 1, "JSON.parse sees one key");
  assert.deepEqual(duplicateJsonKeys(merged), [{ path: "$", key: "gateFileFields" }]);
  assert.deepEqual(duplicateJsonKeys('{"projects":[{"name":"a","fields":[],"fields":["orgId"]}],"why":"x"}'), [{ path: "$.projects[0]", key: "fields" }]);
  assert.deepEqual(duplicateJsonKeys('{"a\\u0062":1,"ab":2}'), [{ path: "$", key: "ab" }]);
  assert.throws(() => duplicateJsonKeys('{"a":1,}'), SyntaxError);
});

// Scanner regressions over the real source/program, not HTTP or pollution-conformance tests.
const actualSiteFindings = new Map();
async function scanActualSiteFile(tsconfig, file) {
  if (!actualSiteFindings.has(file)) {
    const { exclusionFor, scanProjects } = await import("./check-no-proto-reads.mjs");
    const { fileURLToPath } = await import("node:url");
    const root = fileURLToPath(new URL("..", import.meta.url));
    const project = config.projects.find((candidate) => candidate.tsconfig === tsconfig);
    assert.ok(project, `${tsconfig} is configured`);
    assert.equal(project.fields, undefined, `${file} uses the global scan fields`);
    assert.equal(project.functions?.[file], undefined, `${file} has no function filter`);
    assert.equal(exclusionFor(config, file), undefined, `${file} has no exclusion`);
    const { findings, filesScanned } = scanProjects(root, { ...config, projects: [{ ...project, files: [file] }] });
    assert.deepEqual(filesScanned, [file], "the actual source must reach the real scanner");
    actualSiteFindings.set(file, findings);
  }
  return actualSiteFindings.get(file);
}

test("Node bridge runtime: request.url has an own-property guard", async () => {
  const findings = await scanActualSiteFile("scripts/no-proto-reads-extra.tsconfig.json", "packages/bridge-runtime-node/src/runtime.mjs");
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "url"), []);
});

test("Python discovery: directory file.name identifiers avoid mutable RegExp methods", async () => {
  const findings = await scanActualSiteFile("packages/studio/tsconfig.json", "packages/studio/src/project/foreign-sources.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "regexp-decision" && finding.field === "identifier" && finding.site.endsWith("(file.name)")), []);
});

test("Python discovery: module name identifiers avoid mutable RegExp methods", async () => {
  const findings = await scanActualSiteFile("packages/studio/tsconfig.json", "packages/studio/src/project/foreign-sources.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "regexp-decision" && finding.field === "identifier" && finding.site.endsWith("(name)")), []);
});

test("Bridge trace relay: req.url has an own-property guard", async () => {
  const findings = await scanActualSiteFile("packages/studio-adapter-bridge/tsconfig.json", "packages/studio-adapter-bridge/src/traces.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "url"), []);
});

const REVISION_ROUTER = "packages/agent-server/src/deploy/local-revision-router.ts";
const AGENT_SERVER = "packages/agent-server/tsconfig.json";

test("Seven-site gate: revision router keys avoid JSON.stringify of a tuple", async () => {
  const findings = await scanActualSiteFile(AGENT_SERVER, REVISION_ROUTER);
  assert.deepEqual(findings.filter((finding) => finding.category === "json-key"), []);
});

test("Seven-site gate: revision router HTTP handler reads only an own request URL (validation and upstream path)", async () => {
  const findings = await scanActualSiteFile(AGENT_SERVER, REVISION_ROUTER);
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "url"), []);
});

test("Seven-site gate: revision router readiness accepts only an own health status", async () => {
  const findings = await scanActualSiteFile(AGENT_SERVER, REVISION_ROUTER);
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "status"), []);
});

test("Seven-site gate: project auth path check uses a captured RegExp exec", async () => {
  const findings = await scanActualSiteFile(AGENT_SERVER, "packages/agent-server/src/serve/auth/project-auth.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "regexp-decision" && finding.site.includes("STUDIO_PROJECT_AUTH_PATH_PATTERN")), []);
});

test("Seven-site gate: runtime metrics read only an own request URL", async () => {
  const findings = await scanActualSiteFile(AGENT_SERVER, "packages/agent-server/src/serve/runtime-metrics.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "url"), []);
});

test("Seven-site gate: manifest auth path check uses a captured RegExp exec", async () => {
  const findings = await scanActualSiteFile("packages/studio-protocol/tsconfig.json", "packages/studio-protocol/src/manifest.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "regexp-decision" && finding.site.includes("STUDIO_PROJECT_AUTH_PATH_PATTERN")), []);
});

const INGEST_PIPELINE = "packages/memory/src/ingest/pipeline.ts";

test("Seven-site gate: gist sidecars read only own document and neighbor provenance", async () => {
  const findings = await scanActualSiteFile("packages/memory/tsconfig.json", INGEST_PIPELINE);
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "provenance"), []);
});

test("Seven-site gate: gist sidecars read only an own neighbor binding", async () => {
  const findings = await scanActualSiteFile("packages/memory/tsconfig.json", INGEST_PIPELINE);
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "binding"), []);
});

test("Seven-site gate: deploy token origin check reads only an own Host header", async () => {
  const findings = await scanActualSiteFile("packages/studio/tsconfig.json", "packages/studio/src/routes/deploy.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "host"), []);
});

test("Seven-site gate: runtime ownership key serializes primitives only", async () => {
  const findings = await scanActualSiteFile("packages/studio/tsconfig.json", "packages/studio/src/store/revision-ownership.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "json-key"), []);
});

test("Seven-site gate: image deploy reads only an own port option", async () => {
  const findings = await scanActualSiteFile(AGENT_SERVER, "packages/agent-server/src/deploy/local-docker.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "port"), []);
});

const DEPLOY_COMMAND = "packages/cli/src/deploy-command.ts";

test("Seven-site gate: deploy --image-uri name check uses the captured RegExp test helper", async () => {
  const findings = await scanActualSiteFile("packages/cli/tsconfig.json", DEPLOY_COMMAND);
  assert.deepEqual(findings.filter((finding) => finding.category === "regexp-decision" && finding.site.includes("DEPLOYMENT_NAME_PATTERN")), []);
});

test("Seven-site gate: deploy --image-uri reads only an own port flag", async () => {
  const findings = await scanActualSiteFile("packages/cli/tsconfig.json", DEPLOY_COMMAND);
  // localDockerOptions' parsed.port reads are recorded baseline sites, outside this gate.
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.field === "port" && finding.fn.split(".")[0] === "deployCommand"), []);
});

test("Bridge client gate: the thread copy acknowledgement reads only own fields", async () => {
  const findings = await scanActualSiteFile("packages/studio-adapter-bridge/tsconfig.json", "packages/studio-adapter-bridge/src/client.ts");
  assert.deepEqual(findings.filter((finding) => finding.category === "proto-read" && finding.fn.split(".").includes("copy")), []);
});
