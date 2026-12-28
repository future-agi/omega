// The agents that package.json names (`omega.agents`), with an adapter that has no selection of its own: the export that is named opens, and
// nothing else of the project runs.
import assert from "node:assert/strict";
import { existsSync, realpathSync } from "node:fs";
import { writeFile } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { project, requireRegistry } from "./helpers.mjs";

const native = "@bridge-fixture/native";
const source = (name) =>
  `import { writeFileSync } from "node:fs";\nimport { NativeAgent } from "${native}";\nwriteFileSync(new URL("./${name}.ran", import.meta.url), "");\nexport const agent = new NativeAgent(), other = new NativeAgent(), number = 7;\n`;
const row = (more = {}) => ({
  framework: "synthetic-native",
  module: "./src/clerk.mjs",
  export: "agent",
  ...more,
});
async function open(t, agents) {
  const { discover } = await requireRegistry();
  const root = realpathSync(
    await project(t, { "src/clerk.mjs": source("clerk"), "bot.mjs": source("bot") }),
  );
  await writeFile(
    path.join(root, "package.json"),
    JSON.stringify({ type: "module", omega: { agents } }),
  );
  const adapter = await import("../fixtures/registry-contract/adapter.mjs");
  assert.equal(adapter.select, undefined);
  return { root, opened: discover(root, [adapter]) };
}
const ran = (root) => ["src/clerk.ran", "bot.ran"].map((file) => existsSync(path.join(root, file)));

test("an adapter without a selection of its own opens the exports that are named, and no other file runs", async (t) => {
  const { root, opened } = await open(t, [row(), row({ export: "other" })]);
  assert.deepEqual([...(await opened).keys()], ["src.clerk.agent", "src.clerk.other"]);
  assert.deepEqual(ran(root), [true, false]);
  const one = await open(t, [row({ export: "other" })]);
  assert.deepEqual([...(await one.opened).keys()], ["src.clerk.other"]);
});

test("an export that is no agent, or is not there, is refused", async (t) => {
  for (const wrong of ["number", "clerk"]) {
    const { opened } = await open(t, [row({ export: wrong })]);
    await assert.rejects(opened, { message: "Invalid adapter contract" });
  }
});

test("a framework without an adapter is refused before a file runs, and an empty list says that there is none", async (t) => {
  const unknown = await open(t, [row(), row({ framework: "ai", export: "other" })]);
  await assert.rejects(unknown.opened, { message: "Invalid adapter contract" });
  assert.deepEqual(ran(unknown.root), [false, false]);
  const none = await open(t, []);
  assert.equal((await none.opened).size, 0);
  assert.deepEqual(ran(none.root), [false, false]);
});
