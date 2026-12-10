import assert from "node:assert/strict";
import test from "node:test";
import { a4Tree, assertSilent, checkEnv, findings } from "./_fixture-a4.mjs";
import { RULES_FILE, TEMPLATE_FILE, unknownReason } from "./agent-rules.mjs";

/** The names the fixture's code defines: exports, a type, an option type, CLI families, env vars, a package. */
const NAMES = {
  "scripts/docs/sdk-reference.exports.json": JSON.stringify({ sdk: [{ name: "runAgent" }], core: [{ entry: "@omega/core", values: ["createOmega"] }] }),
  "packages/core/package.json": JSON.stringify({ name: "@omega/core", version: "0.0.1", exports: { ".": "./dist/index.js", "./harness-os-sandbox": "./dist/sandbox.js" } }),
  "packages/core/src/types.ts": "export interface RunOutput {\n  text: string;\n}\n",
  "packages/cli/src/cli-main.ts": [
    "export async function main(argv: string[]): Promise<number> {",
    "  const [command] = argv;",
    '  if (command === "run") return 0;',
    '  if (command === "doctor" || command === "dr") return 0;',
    "  throw new Error(`Unknown command: ${command}`);",
    "}",
    ""
  ].join("\n"),
  "scripts/docs/env-descriptions.json": JSON.stringify({ variables: { OMEGA_OFFLINE: { group: "Runtime", description: "No network." } } }),
  "scripts/docs/options-types.json": JSON.stringify({ types: [{ id: "RunAgentOptions", name: "RunAgentOptions", fields: ["maxTurns", { name: "model" }] }] })
};

const CLEAN_RULES = [
  "# Rules for coding agents",
  "",
  "- Run one agent once with `runAgent`, capped by `RunAgentOptions.maxTurns` or `maxTurns` ([how-to](../how-to/retry.md), [test](../../../examples/docs/how-to/retry.test.ts)).",
  "- Diagnose a checkout with `omega doctor` (or `omega dr`), offline with `OMEGA_OFFLINE` ([recipe](../../../examples/cookbook/01-demo/README.md)).",
  "- Import sandboxes from `@omega/core/harness-os-sandbox`; `createOmega` apps return a `RunOutput` in a `Promise` ([how-to](../how-to/retry.md), `examples/docs/how-to/retry.test.ts`).",
  "- Leave `app.run`, `--trace-out`, `openai:gpt-4o-mini` and `tools` to other gates ([how-to](../how-to/retry.md), [test](../../../examples/docs/how-to/retry.test.ts)).",
  ""
].join("\n");

test("agent-rules: rules that link a page and a tested file, in names the code defines, pass (clean)", (t) => {
  const root = a4Tree(t, {
    ...NAMES,
    [RULES_FILE]: CLEAN_RULES,
    [TEMPLATE_FILE]: "# AGENTS.md\n\nRead the local docs first, then run `omega run` with `createOmega`.\n"
  });
  assertSilent(root, "agent-rules");
});

test("agent-rules: rules with no proof and names that do not exist warn, and fail --release (known positive)", (t) => {
  const root = a4Tree(t, {
    ...NAMES,
    [RULES_FILE]: [
      "# Rules for coding agents",
      "",
      "- Always call `runAgentt`.",
      "- Run `omega nope` with `OMEGA_NOPE` from `@omega/nope` ([how-to](../how-to/retry.md)).",
      "- Set `RunAgentOptions.maxTurnz` ([how-to](../how-to/retry.md), [test](../../../examples/docs/how-to/retry.test.ts)).",
      ""
    ].join("\n"),
    [TEMPLATE_FILE]: "# AGENTS.md\n\nBuild with `makeAgent`.\n"
  });
  const development = checkEnv(root, ["--only", "agent-rules"]);
  assert.equal(development.status, 0, development.stdout + development.stderr);
  assert.deepEqual(development.json.violations, []);
  const found = findings(development, "agent-rules");
  for (const expected of [
    [RULES_FILE, "rule-no-page", "Always call `runAgentt`."],
    [RULES_FILE, "rule-no-tested-file", "Always call `runAgentt`."],
    [RULES_FILE, "unknown-identifier", "runAgentt"],
    [RULES_FILE, "unknown-identifier", "omega nope"],
    [RULES_FILE, "unknown-identifier", "OMEGA_NOPE"],
    [RULES_FILE, "unknown-identifier", "@omega/nope"],
    [RULES_FILE, "unknown-identifier", "RunAgentOptions.maxTurnz"],
    [TEMPLATE_FILE, "unknown-identifier", "makeAgent"]
  ]) {
    assert.ok(found.some((entry) => entry.join("\0") === expected.join("\0")), `expected ${JSON.stringify(expected)} in ${JSON.stringify(found, null, 1)}`);
  }
  assert.ok(found.some(([, code, key]) => code === "rule-no-tested-file" && key.startsWith("Run `omega nope`")));
  const release = checkEnv(root, ["--only", "agent-rules", "--release"]);
  assert.equal(release.status, 1);
  assert.deepEqual(findings(release, "agent-rules"), found);
});

test("agent-rules: a tree without the rules file or the template is noted, not failed", (t) => {
  const result = assertSilent(a4Tree(t), "agent-rules");
  assert.ok(result.json.gates.notes.some((note) => note.includes(RULES_FILE)), JSON.stringify(result.json.gates.notes));
});

test("agent-rules: which tokens are read, and how each resolves", () => {
  const names = {
    values: new Set(["runAgent"]),
    types: () => new Set(["RunOutput"]),
    fieldsOf: new Map([["RunAgentOptions", new Set(["maxTurns"])]]),
    allFields: new Set(["maxTurns"]),
    families: new Set(["run"]),
    env: new Set(["OMEGA_OFFLINE"]),
    packages: new Set(["@omega/core"])
  };
  const reasons = Object.fromEntries(["runAgent()", "runAgent(agent, input)", "RunOutput", "RunAgentOptions.maxTurns", "maxTurns", "omega run --json", "Promise", "tools", "app.run", "--flag", "a/b.ts", "openai:gpt-4o"].map((token) => [token, unknownReason(token, names)]));
  assert.ok(Object.values(reasons).every((reason) => reason === null), JSON.stringify(reasons));
  assert.match(unknownReason("omega nope", names), /not a CLI family/);
  assert.match(unknownReason("runAgentt({ model })", names), /runAgentt/);
  assert.match(unknownReason("HarnessHandle.start", names), /HarnessHandle/);
  assert.equal(unknownReason("omega nope", { ...names, families: null }), null, "without a readable dispatch, families are not judged");
});
