import { test } from "node:test";
import assert from "node:assert/strict";
import { parseEnvExample, isConsumed, aliasesFor, findUnwired } from "./check-env-contract.mjs";

test("parses names, skipping comments and blanks", () => {
  assert.deepEqual(
    parseEnvExample("# a comment\n\nFOO=1\nexport BAR=\n   \nBAZ=x=y\n"),
    ["FOO", "BAR", "BAZ"]
  );
});

test("recognises every legitimate consumer shape", () => {
  for (const text of [
    'process.env.FOO',
    'process.env["FOO"]',
    'env?.["FOO"]',          // optional chaining — the shape that defeated the first sweep
    'env?.FOO',
    'image: ${FOO:-default}',
    'echo "$FOO"',
    "environment:\n      FOO: bar",
  ]) {
    assert.equal(isConsumed("FOO", text), true, `should be consumed: ${text}`);
  }
});

test("a bare mention is not a consumer", () => {
  assert.equal(isConsumed("FOO", "# set FOO before running\nFOO=1\n"), false);
  assert.equal(isConsumed("FOO", "the FOO variable controls things"), false);
});

test("resolves the `const X_ENV = \"NAME\"` indirection across files", () => {
  const files = ["a.ts", "b.ts"];
  const texts = { "a.ts": 'export const FOO_ENV = "FOO";', "b.ts": "const v = process.env[FOO_ENV];" };
  assert.deepEqual([...aliasesFor("FOO", texts["a.ts"])], ["FOO_ENV"]);
  assert.deepEqual(findUnwired(["FOO"], files, (f) => texts[f]), []);
});

test("reports a name nothing reads", () => {
  assert.deepEqual(
    findUnwired(["WIRED", "ORPHAN"], ["x.ts"], () => "const a = process.env.WIRED;"),
    ["ORPHAN"]
  );
});

test("a name mentioned only in prose is still unwired", () => {
  assert.deepEqual(
    findUnwired(["ORPHAN"], ["README.md"], () => "Set ORPHAN to configure the sandbox."),
    ["ORPHAN"]
  );
});
