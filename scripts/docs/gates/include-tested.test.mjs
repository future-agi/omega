import assert from "node:assert/strict";
import test from "node:test";
import { assertClean, check, fence, found, tree } from "./_fixture.mjs";

const PAGE = "docs/public-docs/how-to/retry.md";
const add = (lines) => (page) => `${page}\n${lines.join("\n")}\n`;
const include = (target, lang, body) => [`<!-- include: ${target} -->`, fence(lang, body), ""];

test("include-tested: the clean fixture passes (a snippet its test imports, a recipe run-all reaches)", (t) => {
  assertClean(t, "include-tested");
});

test("include-tested: a file no CI runner reaches fails (known positive)", (t) => {
  const root = tree(t, {
    "examples/docs/how-to/orphan.ts": "export const orphan = 1;\n",
    [PAGE]: add(include("examples/docs/how-to/orphan.ts", "ts", ["export const orphan = 1;"]))
  });
  assert.deepEqual(found(check(root, ["--only", "include-tested"]), "include-tested"), [[PAGE, "include-untested", "examples/docs/how-to/orphan.ts"]]);
});

test("include-tested: coverage is derived from what CI runs, so an unwired runner covers nothing", (t) => {
  const root = tree(t, { ".github/workflows/ci.yml": "jobs:\n  verify:\n    steps:\n      - run: pnpm docs:cookbooks\n" });
  assert.deepEqual(found(check(root, ["--only", "include-tested"]), "include-tested"), [[PAGE, "include-untested", "examples/docs/how-to/retry.ts"]]);
});

test("include-tested: files a test names by path or directory count; configuration files need no runner", (t) => {
  const root = tree(t, {
    "examples/cookbook/01-demo/index.test.mjs": [
      'import { answer } from "./index.mjs";',
      'import { readFileSync, readdirSync } from "node:fs";',
      'const spec = readFileSync(new URL("./agent/omega.agent.json", import.meta.url));',
      'const all = readdirSync(new URL("./fixtures", import.meta.url));',
      ""
    ].join("\n"),
    "examples/cookbook/01-demo/agent/omega.agent.json": '{ "id": "demo" }\n',
    "examples/cookbook/01-demo/fixtures/case.json": '{ "case": 1 }\n',
    Dockerfile: "FROM node:22\n",
    [PAGE]: add([
      ...include("examples/cookbook/01-demo/agent/omega.agent.json", "json", ['{ "id": "demo" }']),
      ...include("examples/cookbook/01-demo/fixtures/case.json", "json", ['{ "case": 1 }']),
      ...include("Dockerfile", "dockerfile", ["FROM node:22"])
    ])
  });
  assert.deepEqual(found(check(root, ["--only", "include-tested"]), "include-tested"), []);
});

test("include-tested: migration Before code only on migration pages", (t) => {
  const before = "examples/docs/migrate/langchain/before/agent.ts";
  const body = ["const agent = createAgent({});"];
  const root = tree(t, {
    [before]: `${body[0]}\n`,
    [PAGE]: add(include(before, "ts", body)),
    "docs/public-docs/get-started/migrate/from-langchain.md": ["# From LangChain", "<!-- page: type=migration status=ready -->", "", ...include(before, "ts", body)].join("\n")
  });
  assert.deepEqual(found(check(root, ["--only", "include-tested"]), "include-tested"), [[PAGE, "before-outside-migration", before]]);
});
