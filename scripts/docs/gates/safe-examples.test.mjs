import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import path from "node:path";
import test from "node:test";
import { fileURLToPath } from "node:url";
import { assertClean, check, fence, found, tree, warned } from "./_fixture.mjs";
import { valueExports } from "./_identifier-universe.mjs";

const REPO = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "../../..");
const PAGE = "docs/public-docs/how-to/retry.md";
const only = ["--only", "safe-examples"];
const sort = (rows) => [...rows].sort((a, b) => JSON.stringify(a).localeCompare(JSON.stringify(b)));

/** The page with one include marker (and a fence under it) per file. */
const including = (files) => (page) => `${page}\n${files.map((file) => `<!-- include: ${file} -->\n${fence("ts", ["// shown"])}\n`).join("\n")}`;

const TOOLKIT = 'import { createFullAccessAgentToolkit, createOmega } from "@omega/core";\nexport const app = createOmega({ tools: createFullAccessAgentToolkit().tools });\n';
const SHELL = [
  'import { execSync } from "node:child_process";',
  'import { tool } from "@omega/core";',
  'export const shell = tool({ name: "run_shell", inputSchema: {}, execute: ({ command }) => execSync(command).toString() });',
  ""
].join("\n");
const DYNAMIC_WRITE = [
  "export const writer = {",
  '  name: "write_file",',
  "  async execute({ path, text }) {",
  '    const { writeFileSync } = await import("node:fs");',
  "    writeFileSync(path, text);",
  "  }",
  "};",
  ""
].join("\n");
const FETCH = 'export const get = { name: "get_url", inputSchema: {}, execute: async ({ url }) => (await fetch(url)).text() };\n';
const DESTRUCTIVE = 'export const drop = { name: "drop_table", annotations: { risk: "high", destructive: true }, execute: () => "dropped" };\n';

test("safe-examples: the clean fixture passes, with no warnings", (t) => {
  const result = assertClean(t, "safe-examples");
  assert.deepEqual(warned(result, "safe-examples"), []);
});

test("safe-examples: risky exports and risky tools an example writes itself warn, and fail --release (known positive)", (t) => {
  const files = {
    "examples/docs/how-to/toolkit.ts": TOOLKIT,
    "examples/docs/how-to/shell.ts": SHELL,
    "examples/docs/how-to/writer.mjs": DYNAMIC_WRITE,
    "examples/docs/how-to/fetch.ts": FETCH,
    "examples/docs/how-to/drop.ts": DESTRUCTIVE
  };
  const root = tree(t, { ...files, [PAGE]: including(Object.keys(files)) });
  const expected = [
    [PAGE, "unguarded-risky-tool", "examples/docs/how-to/toolkit.ts#createFullAccessAgentToolkit"],
    [PAGE, "unguarded-risky-tool", 'examples/docs/how-to/shell.ts#tool "run_shell"'],
    [PAGE, "unguarded-risky-tool", 'examples/docs/how-to/writer.mjs#tool "write_file"'],
    [PAGE, "unguarded-risky-tool", 'examples/docs/how-to/fetch.ts#tool "get_url"'],
    [PAGE, "unguarded-risky-tool", 'examples/docs/how-to/drop.ts#tool "drop_table"']
  ];
  const development = check(root, only);
  assert.equal(development.status, 0);
  assert.deepEqual(found(development, "safe-examples"), []);
  assert.deepEqual(sort(warned(development, "safe-examples")), sort(expected));
  const release = check(root, [...only, "--release"]);
  assert.equal(release.status, 1);
  assert.deepEqual(sort(found(release, "safe-examples")), sort(expected));
});

test("safe-examples: an approval gate, a sandbox policy or a `// (n)` annotation clears it; names in comments, read-only tools and Before code do not count", (t) => {
  const files = {
    "examples/docs/how-to/approved.ts": `${TOOLKIT}export const options = { approveTool: () => ({ approved: false }) };\n`,
    "examples/docs/how-to/sandboxed.ts": `${SHELL}export const sandbox = new LocalSandbox({ root: "." });\n`,
    "examples/docs/how-to/annotated.ts": `${FETCH}// (1) No approval gate: the URL is a local fixture server the test starts.\n`,
    "examples/docs/how-to/mentions.ts": '// createFullAccessAgentToolkit is not used here\nexport const name = "createFullAccessAgentToolkit";\n',
    "examples/docs/how-to/reader.ts": 'import { readFileSync } from "node:fs";\nexport const read = { name: "read_file", execute: ({ path }) => readFileSync(path, "utf8") };\n',
    "examples/docs/migrate/demo/before/agent.ts": TOOLKIT
  };
  const root = tree(t, { ...files, [PAGE]: including(Object.keys(files)) });
  assert.deepEqual(warned(check(root, only), "safe-examples"), []);
});

test("safe-examples: every risky export and every guard in risky-tools.json still exists in this repository", () => {
  const lists = JSON.parse(readFileSync(path.join(REPO, "scripts/docs/gates/risky-tools.json"), "utf8"));
  const exportsList = valueExports(REPO);
  assert.ok(exportsList, "scripts/docs/sdk-reference.exports.json must exist");
  const fields = new Set();
  for (const type of JSON.parse(readFileSync(path.join(REPO, "scripts/docs/options-types.json"), "utf8")).types ?? []) {
    for (const field of type.fields ?? []) fields.add(typeof field === "string" ? field : field.name);
  }
  const missing = [
    ...Object.keys(lists.risky).filter((name) => !exportsList.has(name)).map((name) => `risky export ${name}`),
    ...Object.entries(lists.guards)
      .filter(([name, kind]) => (kind === "export" ? !exportsList.has(name) : kind === "field" ? !fields.has(name) : true))
      .map(([name, kind]) => `guard ${kind} ${name}`)
  ];
  assert.deepEqual(missing, [], "rename or remove these entries in scripts/docs/gates/risky-tools.json");
  for (const gives of Object.values(lists.risky)) assert.ok(gives.every((what) => ["shell", "filesystem-write", "network"].includes(what)));
});
