// Fix round 5, finding F1: a member is read wherever its literal sits, at every depth, and no line of
// a report is left out. The last test reads every committed report.
import assert from "node:assert/strict";
import { readdirSync, readFileSync, statSync } from "node:fs";
import path from "node:path";
import { test } from "node:test";
import { apiReport } from "../test-fixtures.mjs";
import { memberKey, readStatement } from "./api-member-tree.mjs";
import { parseReport } from "./api-report-model.mjs";
import { REPO_ROOT } from "./policy.mjs";

const keysOf = (statement) => [...parseReport(apiReport("@omega/demo", [statement])).declarations.values()][0].statements[0].body.members;
const keys = (statement) => [...keysOf(statement).keys()];

test("the second and later arms of a union or intersection have their own keys", () => {
  assert.deepEqual(keys("// @public\nexport type Thing = {\n    kind: \"a\";\n    readonly id: string;\n} | {\n    kind: \"b\";\n    run(input: string): Promise<string>;\n};"), ["kind", "id", "(2).kind", "(2).run"]);
  assert.deepEqual(keys("// @public\nexport type Req = Readonly<{\n    role: string;\n}> & (Readonly<{\n    email: string;\n}> | Readonly<{\n    accountId: string;\n}>);"), ["role", "(2).email", "(3).accountId"]);
  assert.deepEqual(keys("// @public\nexport type Event = (Base & {\n    type: \"a\";\n}) | (Base & {\n    type: \"b\";\n    detail: string;\n});"), ["type", "(2).type", "(2).detail"]);
});

test("a literal in a header, a heritage type argument, or a return type after a parameter keeps its members apart", () => {
  assert.deepEqual(keys("// @public\nexport interface Thing<T extends {\n    a: string;\n}> {\n    readonly id: string;\n    run(input: string): Promise<string>;\n}"), ["a", "(2).id", "(2).run"]);
  assert.deepEqual(keys("// @public\nexport class Thing extends Base<{\n    a: string;\n}> {\n    readonly id: string;\n    run(input: string): Promise<string>;\n}"), ["a", "(2).id", "(2).run"]);
  assert.deepEqual(keys("// @public\nexport function connect(options: {\n    a: string;\n}): {\n    ok: boolean;\n    close(): void;\n};"), ["a", "(2).ok", "(2).close"]);
});

test("a member's own literal is read as members of that member, with their tags", () => {
  const members = keysOf("// @public\nexport interface Thing {\n    run(input: {\n        text: string;\n        // @deprecated\n        legacy?: string;\n    }, options?: {\n        signal?: AbortSignal;\n    }): Promise<{\n        ok: boolean;\n    }>;\n    readonly nested: {\n        readonly deeper: {\n            readonly value: number;\n        };\n    };\n}");
  assert.deepEqual([...members.keys()], ["run", "run.text", "run.legacy", "run.(2).signal", "run.(3).ok", "nested", "nested.deeper", "nested.deeper.value"]);
  assert.equal(members.get("run").code, "run(input: {\n}, options?: {\n}): Promise<{\n}>;", "a member's code is its own lines; its literals' members are their own entries");
  assert.ok(members.get("run.legacy").tags.has("@deprecated"));
  assert.equal(members.get("run.legacy").optional, true);
  assert.equal(members.get("run.(3).ok").owner, "run");
  assert.equal(members.get("run.(3).ok").body, 2);
  assert.equal(members.get("run.(3).ok").opener, "run(input: {…}, options?: {…}): Promise<{");
});

test("a namespace's nested statements are members, and their own members are read too", () => {
  const report = parseReport(apiReport("@omega/demo", ["// @public\nexport namespace Thing {\n    // @public\n    export interface Options {\n        a: string;\n        b: string;\n    }\n\n    // @public\n    export const kind: \"thing\";\n}"]));
  assert.deepEqual([...report.declarations.keys()], ["Thing"], "a blank line inside the namespace does not split the statement");
  assert.deepEqual([...report.declarations.get("Thing").statements[0].body.members.keys()], ["Options", "Options.a", "Options.b", "kind"]);
});

test("comments the emitter keeps inside a union never open a literal, and a lone indented `{` does", () => {
  const statement = "// @public\nexport type Receipt =\n/** The verifier ran {see below. */\n    {\n    readonly status: \"verified\";\n}\n/**\n* It did not run; ends with a brace {\n*/\n| {\n    readonly status: \"abstained\";\n    readonly policy: \"abstain\";\n};";
  assert.deepEqual(keys(statement), ["status", "(2).status", "(2).policy"]);
  const unionOnly = parseReport(apiReport("@omega/demo", ["// @public\nexport type Source =\n/** heuristic */\n\"inferred\"\n/** curated */\n| \"builtin\";"]));
  assert.equal(unionOnly.declarations.get("Source").statements[0].body, null, "a statement that opens no literal has no members");
});

test("static members have their own key, so dropping one is not hidden by an instance member of the name", () => {
  assert.deepEqual(memberKey("static run(input: string): Promise<string>;"), { key: "(run:static)", optional: false });
  assert.deepEqual(memberKey("readonly static id: string;"), { key: "(id:static)", optional: false }, "restated in round 5: a static member was keyed by its bare name");
  assert.deepEqual(keys("// @public\nexport class Thing {\n    run(input: string): Promise<string>;\n    static run(input: string): Promise<string>;\n}"), ["run", "(run:static)"]);
});

test("a line the reader cannot place is an error, never skipped", () => {
  assert.throws(() => readStatement(["interface Thing {", "    a: string;", "            stray: string;", "}"]), /cannot place line 3 .*deeper than a member/);
  assert.throws(() => readStatement(["interface Thing {", "    a: {", "        b: string;"]), /never closes/);
  assert.throws(() => readStatement(["interface Thing {", "    a: string;", "    }", "}"]), /a `\}` where a member was expected/);
  assert.throws(() => readStatement(["function f(): void;", "    stray: string;"]), /after the statement's last line/);
});

/** Every `.api.md` under api-reports/. */
function committedReports() {
  const walk = (dir) => readdirSync(dir).flatMap((name) => (statSync(path.join(dir, name)).isDirectory() ? walk(path.join(dir, name)) : [path.join(dir, name)]));
  return walk(path.join(REPO_ROOT, "api-reports")).filter((file) => file.endsWith(".api.md"));
}

test("every committed report: each line of each statement belongs to exactly one member, the statement, or a member's comment", () => {
  let statements = 0;
  let members = 0;
  let later = 0;
  for (const file of committedReports()) {
    const report = parseReport(readFileSync(file, "utf8"));
    for (const declaration of report.declarations.values()) {
      for (const statement of declaration.statements) {
        if (!statement.body) continue;
        statements += 1;
        const lines = statement.code.split("\n");
        const placed = new Map();
        const place = (index, owner) => {
          assert.equal(placed.get(index), undefined, `${path.relative(REPO_ROOT, file)} ${declaration.name}: line ${index + 1} is read twice (${placed.get(index)} and ${owner})`);
          placed.set(index, owner);
        };
        for (const index of statement.body.ownLines) place(index, "the statement");
        for (const member of statement.body.members.values()) {
          members += 1;
          if (member.body > 0) later += 1;
          for (const index of member.lines) place(index, member.key);
        }
        lines.forEach((line, index) => {
          if (line.trim() === "" || placed.has(index)) return;
          assert.match(line, /^ {4,}\/\//, `${path.relative(REPO_ROOT, file)} ${declaration.name}: line ${index + 1} belongs to no member: ${JSON.stringify(line)}`);
        });
      }
    }
  }
  // The committed reports do hold the shapes F1 named, so this test reads them.
  assert.ok(statements > 1000 && members > 10000 && later > 100, `only ${statements} statements, ${members} members, ${later} in a later literal`);
});
