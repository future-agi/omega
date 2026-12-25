// The AI SDK's versions 5 and 6 ship one copy for `import` and one for `require`; an agent belongs to one of them. The packages here are
// stand-ins with the layout and the class names of versions 5, 6 and 7.
import assert from "node:assert/strict";
import { rm } from "node:fs/promises";
import path from "node:path";
import test from "node:test";
import { put, requireRegistry, workspace } from "./helpers.mjs";
import * as mastra from "../src/adapters/mastra.ts";
import * as vercel from "../src/adapters/vercel-ai.ts";

const body = (name) => `class ${name} { generate() {} stream() {} }`;
const SDKS = {
  5: { className: "Experimental_Agent", exports: { import: "./index.mjs", require: "./index.js" } },
  6: { className: "ToolLoopAgent", exports: { import: "./index.mjs", require: "./index.js" } },
  7: { className: "ToolLoopAgent", exports: { import: "./index.mjs", default: "./index.mjs" } },
};
async function project(t, version, files, type = "commonjs") {
  const root = await workspace(t),
    { className, exports } = SDKS[version];
  await put(root, "package.json", JSON.stringify({ type }));
  await put(
    root,
    "node_modules/ai/package.json",
    JSON.stringify({
      name: "ai",
      version: `${version}.0.0`,
      exports: { ".": exports, "./package.json": "./package.json" },
    }),
  );
  await put(root, "node_modules/ai/index.mjs", `export ${body(className)}\n`);
  if (exports.require !== undefined)
    await put(
      root,
      "node_modules/ai/index.js",
      `${body(className)}\nexports.${className} = ${className};\n`,
    );
  for (const [name, source] of Object.entries(files)) await put(root, name, source);
  return root;
}
const described = async (root, adapters = [vercel]) => {
  const { discover } = await requireRegistry();
  return [...(await discover(root, adapters))].map(([id, { entry, agent }]) => ({
    id,
    error: entry.loadError,
    framework: entry.framework,
    agent,
  }));
};

for (const [version, { className }] of Object.entries(SDKS)) {
  test(`an agent of version ${version} is found in an ESM and in a CommonJS file`, async (t) => {
    const root = await project(t, version, {
      "esm.mjs": `import { ${className} } from 'ai';\nexport const agent = new ${className}();\nexport const same = agent;\nexport const model = { stream() {} };\n`,
      "typed.mts": `import { ${className} } from 'ai';\nexport const agent: ${className} = new ${className}();\n`,
    });
    const commonJs = await project(t, version, {
      "common.js": `const {\n  ${className},\n} = require('ai');\nconst agent = new ${className}();\nmodule.exports = Object.assign({}, { agent });\n`,
      "other.cjs": `"use strict";\nconst ai_1 = require("ai");\nexports.agent = new ai_1.${className}();\n`,
    });
    for (const [folder, ids] of [
      [root, ["esm.agent", "typed.agent"]],
      [commonJs, ["common.agent", "other.agent"]],
    ])
      assert.deepEqual(
        (await described(folder)).map((item) => [item.id, item.error, item.framework]),
        ids.map((id) => [id, undefined, "ai"]),
      );
  });
}

test("an export with the methods of an agent is named with the reason when no agent is found", async (t) => {
  const root = await project(t, 6, {
    "agent.mjs":
      "import { ToolLoopAgent } from 'ai';\nclass Mine { generate() {} stream() {} }\nexport const helper = new Mine();\nexport const _hidden = new Mine();\nexport const streamOnly = { stream() {} };\n",
  });
  const [entry, ...rest] = await described(root);
  assert.deepEqual(rest, []);
  assert.equal(entry.id, "agent.helper");
  assert.equal(entry.error.code, "agent_not_taken");
  assert.match(
    entry.error.message,
    /^helper has the methods of an agent, but it is not one of the ai package that this project has installed/,
  );
  assert.match(entry.error.hint, /npm ls ai/);
  // Beside a real agent it stays unnamed: a project's own helper is no fault.
  await put(
    root,
    "real.mjs",
    "import { ToolLoopAgent } from 'ai';\nexport const agent = new ToolLoopAgent();\n",
  );
  assert.deepEqual(
    (await described(root)).map((item) => item.id),
    ["real.agent"],
  );
});

test("a CommonJS file is loaded only for a require that begins a line", async (t) => {
  const root = await project(t, 6, {
    "inside.cjs":
      "exports.load = () => {\n  require('ai');\n};\nthrow new Error('must not run');\n",
    "comment.js":
      "// const { ToolLoopAgent } = require('ai');\nexports.old = 1;\nthrow new Error('must not run');\n",
    "unrelated.js":
      "const path = require('node:path');\nexports.old = 1;\nthrow new Error('must not run');\n",
  });
  assert.deepEqual(await described(root), []);
});

test("a CommonJS file beside an agent is not run", async (t) => {
  const stop = "throw new Error('must not run');\n";
  const root = await project(t, 7, {
    "agent.mjs": "import { ToolLoopAgent } from 'ai';\nexport const agent = new ToolLoopAgent();\n",
    "usage.cjs": `const { ToolLoopAgent } = require('ai');\nexports.old = 1;\n${stop}`,
    "ends.cjs": "const ai = require('ai');\nexports.old = 1;\nprocess.exit(2);\n",
    "docs.mjs": `export const text = \`\nconst ai = require('ai');\n\`;\n${stop}`,
  });
  assert.deepEqual(
    (await described(root)).map((item) => [item.id, item.error]),
    [["agent.agent", undefined]],
  );
});

test("a CommonJS file that exports nothing is a script and is not run", async (t) => {
  const root = await project(t, 6, {
    "script.cjs": "const ai = require('ai');\nthrow new Error('must not run');\n",
    "agent.cjs": "const { ToolLoopAgent } = require('ai');\nexports.agent = new ToolLoopAgent();\n",
  });
  assert.deepEqual(
    (await described(root)).map((item) => item.id),
    ["agent.agent"],
  );
});

test("a Mastra agent is found from either copy of its package", async (t) => {
  const root = await workspace(t),
    target = (file) => ({ types: "./agent.d.ts", default: file });
  await put(root, "package.json", "{}");
  await put(
    root,
    "node_modules/@mastra/core/package.json",
    JSON.stringify({
      name: "@mastra/core",
      version: "1.0.0",
      exports: {
        "./agent": { import: target("./agent.js"), require: target("./agent.cjs") },
        "./package.json": "./package.json",
      },
      type: "module",
    }),
  );
  await put(root, "node_modules/@mastra/core/agent.js", `export ${body("Agent")}\n`);
  await put(
    root,
    "node_modules/@mastra/core/agent.cjs",
    `${body("Agent")}\nexports.Agent = Agent;\n`,
  );
  await put(
    root,
    "esm.mjs",
    "import { Agent } from '@mastra/core/agent';\nexport const agent = new Agent();\n",
  );
  const found = async () =>
    (await described(root, [mastra, vercel])).map((item) => [item.id, item.framework]);
  assert.deepEqual(await found(), [["esm.agent", "@mastra/core"]]);
  await rm(path.join(root, "esm.mjs"));
  await put(
    root,
    "common.cjs",
    "const { Agent } = require('@mastra/core/agent');\nexports.agent = new Agent();\n",
  );
  assert.deepEqual(await found(), [["common.agent", "@mastra/core"]]);
});
