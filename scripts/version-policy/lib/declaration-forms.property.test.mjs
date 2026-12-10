// Fix round 3, finding 1, as a property, widened in fix round 5 (findings F1, A3, A4, A5): whatever
// form a declaration has before and after, every member it loses is `removed`, wherever the member
// sits: the first literal or a later one (a union's second arm, the body after a type parameter's
// constraint or a heritage type argument, a return type after a parameter), a literal a member spells
// out, a namespace's nested interface, a static member. No member it keeps is removed, a member nested
// in a removed member goes with it, no `api-compatible` note waives a removal, and the deprecation
// window sees exactly the members that were deprecated. Members are grouped by what a statement
// declares (a type, a value, a function's literals, a namespace), so a declaration that moves between
// groups loses the old group's members. The seed is printed with every failure; VERSION_POLICY_SEED
// replays one run.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiReport } from "../test-fixtures.mjs";
import { assessApiChanges, reportKey } from "./api-assessment.mjs";
import { diffReports } from "./api-diff.mjs";
import { parseReport } from "./api-report-model.mjs";

// The oracle names paths itself (the documented naming, not the implementation's): a member of a
// statement's first literal is `key`, of its n-th `(n).key`, and of a member's literal `owner.key`.
const memberPath = (owner, body, key) => `${owner === null ? "" : `${owner}.`}${body === 0 ? "" : `(${body + 1}).`}${key}`;

const SEED = Number(process.env.VERSION_POLICY_SEED ?? 20261020);
const CASES = Number(process.env.VERSION_POLICY_CASES ?? 1500);

/** mulberry32: a small seeded generator, so a failing case can be replayed. */
function generator(seed) {
  let state = seed >>> 0;
  return () => {
    state = (state + 0x6d2b79f5) >>> 0;
    let t = state;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

// Member text is the same in every form, so a member that is kept reads the same and only the form changes.
const SHAPE = {
  id: "readonly id: string;",
  run: "run(input: string): Promise<string>;",
  legacyName: "readonly legacyName?: string;",
  mode: "readonly mode: \"fast\" | \"safe\";",
  label: "label(): string;"
};
const SMALL = { a: "a: string;", b: "b?: number;", c: "readonly c: boolean;" };
const NAMESPACE = { kind: "const kind: \"thing\";", VERSION: "const VERSION: 1;", defaults: "function defaults(): Thing;" };

/**
 * A literal's lines at `indent`, and its entries { path, owner, tagged }: each key of `pool` with
 * probability 0.6, a third of them `@deprecated`. `prefix` turns a member line into a static one.
 */
function literal(random, pool, indent, owner, body, prefix = "") {
  const pad = " ".repeat(indent);
  const lines = [];
  const entries = [];
  for (const key of Object.keys(pool)) {
    if (random() >= 0.6) continue;
    const tagged = random() < 0.3;
    if (tagged) lines.push(`${pad}// @deprecated`);
    lines.push(`${pad}${prefix}${pool[key]}`);
    entries.push({ path: memberPath(owner, body, prefix ? `(${key}:static)` : key), owner, tagged });
  }
  return { lines, entries };
}

/** A member at 4 spaces whose own type is a literal of SMALL: its line, the literal, its closer. */
function holder(random, name, open, close, owner = null) {
  const tagged = random() < 0.3;
  const inner = literal(random, SMALL, 8, memberPath(owner, 0, name), 0);
  return { lines: [...(tagged ? ["    // @deprecated"] : []), `    ${open}`, ...inner.lines, `    ${close}`], entries: [{ path: memberPath(owner, 0, name), owner, tagged }, ...inner.entries] };
}

/** Each form: its group, and a builder of its statement's code lines and entries. */
const FORMS = {
  interface: ["type", (r) => one(["export interface Thing {"], [literal(r, SHAPE, 4, null, 0)], "}")],
  "type literal": ["type", (r) => one(["export type Thing = {"], [literal(r, SHAPE, 4, null, 0)], "};")],
  class: ["type", (r) => one(["export class Thing {"], [literal(r, SHAPE, 4, null, 0)], "}")],
  "abstract class": ["type", (r) => one(["export abstract class Thing {"], [literal(r, SHAPE, 4, null, 0)], "}")],
  "const object": ["value", (r) => one(["export const Thing: {"], [literal(r, SHAPE, 4, null, 0)], "};")],
  "function parameter": ["function", (r) => one(["export function Thing(options: {"], [literal(r, SHAPE, 4, null, 0)], "}): void;")],
  "type alias": [null, null],
  union: ["type", (r) => one(["export type Thing = {", "} | {"], [literal(r, SMALL, 4, null, 0), literal(r, SHAPE, 4, null, 1)], "};")],
  "constraint header": ["type", (r) => one(["export interface Thing<T extends {", "}> {"], [literal(r, SMALL, 4, null, 0), literal(r, SHAPE, 4, null, 1)], "}")],
  "heritage argument": ["type", (r) => one(["export class Thing extends Base<{", "}> {"], [literal(r, SMALL, 4, null, 0), literal(r, SHAPE, 4, null, 1)], "}")],
  "return literal": ["function", (r) => one(["export function Thing(options: {", "}): {"], [literal(r, SMALL, 4, null, 0), literal(r, SHAPE, 4, null, 1)], "};")],
  "member literal": ["type", (r) => one(["export interface Thing {"], [merge(holder(r, "options", "readonly options: {", "};"), literal(r, SHAPE, 4, null, 0))], "}")],
  "static members": ["type", (r) => one(["export class Thing {"], [merge(literal(r, SHAPE, 4, null, 0), literal(r, SHAPE, 4, null, 0, "static "))], "}")]
};

function merge(...parts) {
  return { lines: parts.flatMap((part) => part.lines), entries: parts.flatMap((part) => part.entries) };
}

/** A statement: `openers` (the first line, then each separator that closes a literal and opens the next), its literals, and its last line. */
function one(openers, literals, close) {
  const lines = [openers[0]];
  literals.forEach((part, index) => {
    lines.push(...part.lines);
    lines.push(index + 1 < openers.length ? openers[index + 1] : close);
  });
  return { lines, entries: literals.flatMap((part) => part.entries) };
}

function statement(random, group, built) {
  const deprecated = random() < 0.15;
  return { group, deprecated, text: [`// @public${deprecated ? " @deprecated" : ""}`, ...built.lines].join("\n"), entries: built.entries };
}

/** A random declaration of Thing: its statements, each with its group and entries. */
function randomDeclaration(random) {
  const names = Object.keys(FORMS);
  const form = names[Math.floor(random() * names.length)];
  const [group, build] = FORMS[form];
  const statements = [];
  if (build) statements.push(statement(random, group, build(random)));
  else {
    const deprecated = random() < 0.15;
    statements.push({ group: null, deprecated, text: `// @public${deprecated ? " @deprecated" : ""}\nexport type Thing = Pick<ThingBase, "id">;`, entries: [] });
  }
  if (form === "function parameter" && random() < 0.5) {
    if (random() < 0.5) statements.push(statement(random, "function", one(["export function Thing(input: {"], [literal(random, SHAPE, 4, null, 0)], "}): void;")));
    else statements.push(statement(random, null, { lines: ["export function Thing(): void;"], entries: [] }));
  }
  if (random() < 0.35) {
    const nested = random() < 0.5;
    const body = nested ? merge(holder(random, "Options", "export interface Options {", "}"), literal(random, NAMESPACE, 4, null, 0)) : literal(random, NAMESPACE, 4, null, 0);
    statements.push(statement(random, "namespace", one(["export namespace Thing {"], [body], "}")));
  }
  return { form, statements, allDeprecated: statements.every((part) => part.deprecated) };
}

/** Per group, the paths its statements declare, and each path's owner. */
function pathsByGroup(declaration) {
  const groups = new Map();
  for (const part of declaration.statements) {
    if (!part.group) continue;
    if (!groups.has(part.group)) groups.set(part.group, new Map());
    for (const entry of part.entries) groups.get(part.group).set(entry.path, entry.owner);
  }
  return groups;
}

/** What the oracle expects a removed member's `deprecatedBefore` to be: deprecated in every statement that declares it. */
function expectedDeprecated(declaration, path) {
  if (declaration.allDeprecated) return true;
  const deprecatedIn = (part, target) => {
    const entry = part.entries.find((candidate) => candidate.path === target);
    return part.deprecated || entry.tagged || (entry.owner !== null && deprecatedIn(part, entry.owner));
  };
  const declaring = declaration.statements.filter((part) => part.group && part.entries.some((entry) => entry.path === path));
  return declaring.length > 0 && declaring.every((part) => deprecatedIn(part, path));
}

const KEY = reportKey("@omega/demo", ".");
const RECORD = { package: "@omega/demo", entry: ".", tier: "stable", file: "api-reports/demo/index.api.md" };
const side = (report) => new Map([[KEY, { ...RECORD, report }]]);
const NOTE = (item) => ({ package: "@omega/demo", entry: ".", item, reason: "reviewed: every existing caller still compiles" });
const describe = (declaration) => `${declaration.form} [${declaration.statements.length} statement(s)]`;

test(`property: a declaration that changes form reports every member it loses as removed, at every depth (seed ${SEED}, ${CASES} cases)`, () => {
  const random = generator(SEED);
  const forms = new Set();
  const reached = new Set();
  let removals = 0;
  for (let index = 0; index < CASES; index += 1) {
    const before = randomDeclaration(random);
    const after = randomDeclaration(random);
    forms.add(`${before.form} -> ${after.form}`);
    const where = `seed ${SEED} case ${index}: ${describe(before)} -> ${describe(after)}\n--- before\n${before.statements.map((part) => part.text).join("\n\n")}\n--- after\n${after.statements.map((part) => part.text).join("\n\n")}`;
    const oldReport = parseReport(apiReport("@omega/demo", before.statements.map((part) => part.text)));
    const newReport = parseReport(apiReport("@omega/demo", after.statements.map((part) => part.text)));

    // Lost: a path the old side's group declares and the new side's does not, unless the member it is
    // nested in is lost too (that member's removal is the finding).
    const lost = new Set();
    const was = pathsByGroup(before);
    const is = pathsByGroup(after);
    for (const [group, paths] of was) {
      const kept = is.get(group) ?? new Map();
      for (const [path, owner] of paths) if (!kept.has(path) && (owner === null || kept.has(owner))) lost.add(`Thing.${path}`);
    }
    const removed = diffReports(oldReport, newReport).filter((finding) => finding.change === "removed").map((finding) => finding.item);
    assert.deepEqual(new Set(removed), lost, where);
    assert.equal(removed.length, lost.size, `${where}\nno member is removed twice`);

    // A note on the name and on every path it ever had: removals still need a major, unwaived.
    const everyPath = new Set([...was.values(), ...is.values()].flatMap((paths) => [...paths.keys()]));
    const notes = ["Thing", ...[...everyPath].map((path) => `Thing.${path}`)].map(NOTE);
    const { findings, needed } = assessApiChanges({ entries: new Map([[KEY, { ...RECORD }]]), before: side(oldReport), after: side(newReport), compatible: notes });
    for (const finding of findings.filter((f) => f.change === "removed")) {
      const path = finding.item.slice("Thing.".length);
      assert.equal(finding.compatible, undefined, `${where}\n${finding.item} was waived`);
      assert.equal(finding.bump, "major", `${where}\n${finding.item}`);
      assert.equal(finding.deprecatedBefore, expectedDeprecated(before, path), `${where}\n${finding.item} deprecatedBefore`);
      if (/^\(\d+\)\./.test(path)) reached.add("a later literal");
      if (/^\(\w+:static\)$/.test(path)) reached.add("a static member");
      if (/^(options|Options)\./.test(path)) reached.add("a member's literal");
    }
    if (lost.size) assert.equal(needed.get("@omega/demo"), "major", where);
    else assert.notEqual(needed.get("@omega/demo"), "major", `${where}\nonly removals are left unwaived here`);
    removals += lost.size;
  }
  // The generator reaches the form changes the findings named, and removals at every depth happen.
  for (const change of ["interface -> type literal", "interface -> type alias", "interface -> class", "class -> abstract class", "function parameter -> const object", "union -> type literal", "constraint header -> interface", "heritage argument -> class", "return literal -> function parameter", "member literal -> interface", "static members -> class", "interface -> function parameter"]) {
    assert.ok(forms.has(change), `the generator never produced ${change}; raise VERSION_POLICY_CASES`);
  }
  assert.deepEqual([...reached].sort(), ["a later literal", "a member's literal", "a static member"], "removals reach every depth");
  assert.ok(removals > CASES / 2, `only ${removals} removals in ${CASES} cases`);
});

test("a dropped overload is a change of the name, not a removal; a note may waive it, the README says when", () => {
  const two = parseReport(apiReport("@omega/demo", ["// @public\nexport function f(a: string): void;", "// @public\nexport function f(a: number): void;"]));
  const one = parseReport(apiReport("@omega/demo", ["// @public\nexport function f(a: string | number): void;"]));
  assert.deepEqual(diffReports(two, one).map((f) => `${f.change} ${f.item} ${f.detail}`), ["changed f function + function -> function"]);
});

test("const enums parse under their own names, so removing one is `removed <Name>`", () => {
  const colors = "// @public\nexport const enum Color {\n    Red = 0\n}";
  const sizes = "// @public\nexport const enum Size {\n    Big = 0\n}";
  const both = parseReport(apiReport("@omega/demo", [colors, sizes, "// @public\nexport const enumValue: number;"]));
  assert.deepEqual([...both.declarations.keys()], ["Color", "Size", "enumValue"]);
  assert.equal(both.declarations.get("Color").kind, "const enum");
  assert.equal(both.declarations.get("enumValue").kind, "const");
  const removed = diffReports(both, parseReport(apiReport("@omega/demo", [sizes, "// @public\nexport const enumValue: number;"])));
  assert.deepEqual(removed.map((f) => `${f.change} ${f.item}`), ["removed Color"]);
});
