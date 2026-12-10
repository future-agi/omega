// Fix round 5, finding A6: a literal extracted into a named type (or a named type inlined) is
// compared member by member through that type; the text change stays a finding a note may waive,
// and anything but the plain case leaves the removals standing.
import assert from "node:assert/strict";
import { test } from "node:test";
import { apiReport } from "../test-fixtures.mjs";
import { assessApiChanges, reportKey } from "./api-assessment.mjs";
import { diffReports } from "./api-diff.mjs";
import { parseReport } from "./api-report-model.mjs";

const report = (...statements) => parseReport(apiReport("@omega/demo", statements));
const changes = (before, after) => diffReports(before, after).map((f) => `${f.change} ${f.item}${f.detail ? ` [${f.detail}]` : ""}`).sort();

const INLINE = "// @public\nexport function connect(options: {\n    a: string;\n    b?: number;\n}): void;";
const NAMED = "// @public\nexport function connect(options: ConnectOptions): void;";
const OPTIONS = (...members) => `// @public\nexport interface ConnectOptions {\n${members.map((m) => `    ${m}`).join("\n")}\n}`;

test("extracting a parameter literal into an interface with the same members removes nothing", () => {
  assert.deepEqual(changes(report(INLINE), report(NAMED, OPTIONS("a: string;", "b?: number;"))), ["added ConnectOptions", "changed connect [declaration text]"]);
  // A type alias of the literal reads the same.
  assert.deepEqual(changes(report(INLINE), report(NAMED, "// @public\nexport type ConnectOptions = {\n    a: string;\n    b?: number;\n};")), ["added ConnectOptions", "changed connect [declaration text]"]);
});

test("what the named type changes on the way is still found: a lost member is removed, a new required one breaks", () => {
  assert.deepEqual(changes(report(INLINE), report(NAMED, OPTIONS("a: string;"))), ["added ConnectOptions", "changed connect [declaration text]", "removed connect.b"]);
  assert.deepEqual(changes(report(INLINE), report(NAMED, OPTIONS("a: string;", "b?: number;", "c: boolean;"))), ["added ConnectOptions", "added-required connect.c", "changed connect [declaration text]"]);
  assert.deepEqual(changes(report(INLINE), report(NAMED, OPTIONS("a: number;", "b?: number;"))), ["added ConnectOptions", "changed connect [declaration text]", "changed connect.a [member text]"]);
});

test("inlining a named type is the same comparison the other way", () => {
  assert.deepEqual(changes(report(NAMED, OPTIONS("a: string;", "b?: number;")), report(INLINE, OPTIONS("a: string;", "b?: number;"))), ["changed connect [declaration text]"]);
  assert.deepEqual(changes(report(NAMED, OPTIONS("a: string;", "b?: number;", "c?: string;")), report(INLINE, OPTIONS("a: string;", "b?: number;", "c?: string;"))), ["changed connect [declaration text]", "removed connect.c"]);
});

test("a member's literal extracted into a named type: the member's text change is the only finding", () => {
  const before = report("// @public\nexport interface Thing {\n    readonly id: string;\n    run(input: {\n        text: string;\n        // @deprecated\n        legacy?: string;\n    }): {\n        ok: boolean;\n    };\n}");
  const named = (...members) => report("// @public\nexport interface Thing {\n    readonly id: string;\n    run(input: RunInput): {\n        ok: boolean;\n    };\n}", `// @public\nexport interface RunInput {\n${members.map((m) => `    ${m}`).join("\n")}\n}`);
  // The return literal was `run.(2)` beside the parameter literal and stays `run.(2)`, not a removal.
  assert.deepEqual(changes(before, named("text: string;", "// @deprecated", "legacy?: string;")), ["added RunInput", "changed Thing.run [member text]"]);
  assert.deepEqual(changes(before, named("text: string;")), ["added RunInput", "changed Thing.run [member text]", "removed Thing.run.legacy"]);
  assert.deepEqual(changes(before, named("text: string;", "legacy?: string;")), ["added RunInput", "changed Thing.run [member text]", "undeprecated Thing.run.legacy"]);
  assert.deepEqual(changes(named("text: string;", "// @deprecated", "legacy?: string;"), before), ["changed Thing.run [member text]", "removed RunInput"]);
});

test("anything but the plain case leaves the removals standing", () => {
  const removed = (after) => changes(report(INLINE), after).filter((line) => line.startsWith("removed connect."));
  assert.deepEqual(removed(report("// @public\nexport function connect(options: Partial<ConnectOptions>): void;", OPTIONS("a: string;", "b?: number;"))), ["removed connect.a", "removed connect.b"], "a wrapped name");
  assert.deepEqual(removed(report("// @public\nexport function connect(options: ConnectOptions, strict: boolean): void;", OPTIONS("a: string;", "b?: number;"))), ["removed connect.a", "removed connect.b"], "another edit in the same text");
  assert.deepEqual(removed(report(NAMED, "// @public\nexport interface ConnectOptions extends Base {\n    a: string;\n    b?: number;\n}")), ["removed connect.a", "removed connect.b"], "a heritage clause");
  assert.deepEqual(removed(report(NAMED, "// @public\nexport interface ConnectOptions<T> {\n    a: string;\n    b?: number;\n}")), ["removed connect.a", "removed connect.b"], "type parameters");
  assert.deepEqual(removed(report(NAMED, "// @public @deprecated\nexport interface ConnectOptions {\n    a: string;\n    b?: number;\n}")), ["removed connect.a", "removed connect.b"], "a deprecated named type");
  assert.deepEqual(removed(report(NAMED)), ["removed connect.a", "removed connect.b"], "a name the report does not declare");
  const overloads = report(INLINE, "// @public\nexport function connect(): void;");
  assert.deepEqual(changes(overloads, report(NAMED, "// @public\nexport function connect(): void;", OPTIONS("a: string;", "b?: number;"))).filter((line) => line.startsWith("removed")), ["removed connect.a", "removed connect.b"], "overloads");
});

test("in the assessment the extraction needs only its reviewed note, and a removal through it is never waived", () => {
  const KEY = reportKey("@omega/demo", ".");
  const RECORD = { package: "@omega/demo", entry: ".", tier: "stable", file: "api-reports/demo/index.api.md" };
  const side = (parsed) => new Map([[KEY, { ...RECORD, report: parsed }]]);
  const note = { package: "@omega/demo", entry: ".", item: "connect", reason: "reviewed: ConnectOptions has the literal's members" };
  const same = assessApiChanges({ entries: new Map([[KEY, { ...RECORD }]]), before: side(report(INLINE)), after: side(report(NAMED, OPTIONS("a: string;", "b?: number;"))), compatible: [note] });
  assert.equal(same.needed.get("@omega/demo"), "minor");
  assert.deepEqual(same.unusedAnnotations, []);
  const lossy = assessApiChanges({ entries: new Map([[KEY, { ...RECORD }]]), before: side(report(INLINE)), after: side(report(NAMED, OPTIONS("a: string;"))), compatible: [note] });
  assert.equal(lossy.needed.get("@omega/demo"), "major");
  assert.equal(lossy.findings.find((f) => f.item === "connect.b").deprecatedBefore, false);
});

// Fix round 6, finding 4: in `connect<ConnectOptions extends object>(options: ConnectOptions, ...)`
// the name is the type parameter, not the report's interface of that name, so nothing was extracted.
test("a literal that became a type parameter's name is not lifted through an interface of that name", () => {
  const generic = (options) => `// @public\nexport function connect<ConnectOptions extends object>(options: ${options}, extra: ConnectOptions): void;`;
  const before = report(generic("{\n    a: string;\n    b?: number;\n}"), OPTIONS("a: string;", "b?: number;"));
  const after = report(generic("ConnectOptions"), OPTIONS("a: string;", "b?: number;"));
  assert.deepEqual(changes(before, after), ["changed connect [declaration text]", "removed connect.a", "removed connect.b"]);
  // The reverse is not an inlining either: a caller that passed any object now has to pass `a`.
  assert.deepEqual(changes(after, before), ["added connect.b", "added-required connect.a", "changed connect [declaration text]"]);
  // A member's own type parameter shadows the name just the same.
  const thing = (input) => `// @public\nexport interface Thing {\n    run<RunInput>(input: ${input}): RunInput;\n}`;
  const runInput = "// @public\nexport interface RunInput {\n    text: string;\n}";
  assert.deepEqual(changes(report(thing("{\n        text: string;\n    }"), runInput), report(thing("RunInput"), runInput)), ["changed Thing.run [member text]", "removed Thing.run.text"]);
});

test("a type argument that names the interface does not stop the extraction", () => {
  const promised = "// @public\nexport function connect(options: ConnectOptions): Promise<ConnectOptions>;";
  const inline = "// @public\nexport function connect(options: {\n    a: string;\n    b?: number;\n}): Promise<ConnectOptions>;";
  assert.deepEqual(changes(report(inline, OPTIONS("a: string;", "b?: number;")), report(promised, OPTIONS("a: string;", "b?: number;"))), ["changed connect [declaration text]"]);
});
