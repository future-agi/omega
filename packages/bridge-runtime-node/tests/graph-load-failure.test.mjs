// Why a JavaScript or TypeScript graph that langgraph.json names does not load: the file, the line and one step, as for a Python graph.
// Nothing of an error's own text is said, because it can hold what the project read.
import assert from "node:assert/strict";
import { realpathSync } from "node:fs";
import test from "node:test";
import { graphFailure } from "../src/load-failure.mjs";
import { api, put, requireRegistry, startRuntime, workspace } from "./helpers.mjs";

/** @langchain/langgraph and @langchain/core as they are installed: an ESM and a CommonJS build, each with classes of its own. */
const sdk = {
  "@langchain/langgraph": [
    "class CompiledStateGraph { constructor(options) { Object.assign(this, options); } }",
    "class StateGraph { addNode() { return this; } addEdge() { return this; } compile(options = {}) { return new CompiledStateGraph(options); } }",
    "class MemorySaver {}",
    "const isInterrupted = () => false;",
  ],
  "@langchain/core": ["class HumanMessage {}", "class AIMessage {}", "class AIMessageChunk {}"],
};
const names = {
  "@langchain/langgraph": "CompiledStateGraph, StateGraph, MemorySaver, isInterrupted",
  "@langchain/core": "HumanMessage, AIMessage, AIMessageChunk",
};
const subpath = { "@langchain/langgraph": ".", "@langchain/core": "./messages" };
async function install(root, folder = "node_modules", { required = true } = {}) {
  for (const [name, lines] of Object.entries(sdk)) {
    const at = `${folder}/${name}`,
      builds = { import: { default: "./dist/index.js" } };
    if (required) builds.require = { default: "./dist/index.cjs" };
    await put(
      root,
      `${at}/package.json`,
      JSON.stringify({
        name,
        type: "module",
        exports: { [subpath[name]]: builds, "./package.json": "./package.json" },
      }),
    );
    await put(root, `${at}/dist/index.js`, `${lines.join("\n")}\nexport { ${names[name]} };\n`);
    await put(
      root,
      `${at}/dist/index.cjs`,
      `${lines.join("\n")}\nmodule.exports = { ${names[name]} };\n`,
    );
  }
}
async function project(t, files, { type = "module", options } = {}) {
  const root = realpathSync(await workspace(t));
  await put(root, "package.json", JSON.stringify(type === undefined ? {} : { type }));
  await install(root, "node_modules", options);
  for (const [file, text] of Object.entries(files)) await put(root, file, text);
  return root;
}
const load = async (root, module, exported) =>
  (await requireRegistry()).selectLangGraph(root, "agent", module, exported);
/** Code, message and hint of the load error of one graph. */
async function fails(t, files, module = "./src/agent.ts", exported = "graph", settings) {
  const root = await project(t, files, settings);
  const error = await load(root, module, exported).then(
    () => assert.fail("the graph must not load"),
    (reason) => reason,
  );
  const failed = graphFailure(error, root, module, exported);
  return failed === undefined
    ? undefined
    : [failed.loadError.code, failed.loadError.message, failed.loadError.hint];
}
const graph = (options = "") =>
  `import { StateGraph } from "@langchain/langgraph";\nexport const builder = new StateGraph();\nexport const graph = builder.compile(${options});\n`;

test("a graph that does not compile: its file and line, also of a file that it loads", async (t) => {
  assert.deepEqual(
    await fails(t, { "src/agent.ts": `${graph()}const a: number = 1;\nconst b: = 2;\n` }),
    [
      "module_failed",
      "src/agent.ts:5 does not compile",
      "Correct line 5 of src/agent.ts and save the file.",
    ],
  );
  assert.deepEqual(
    await fails(t, {
      "src/agent.ts": `import "./tools.js";\n${graph()}`,
      "src/tools.ts": "export const one = 1;\n\nexport const = 'hunter2';\n",
    }),
    [
      "module_failed",
      "src/tools.ts:3 does not compile",
      "Correct line 3 of src/tools.ts and save the file.",
    ],
  );
});

test("a JavaScript graph with a syntax error", async (t) => {
  assert.deepEqual(
    await fails(t, { "src/agent.mjs": `${graph()}const b = = 2;\n` }, "./src/agent.mjs"),
    [
      "module_failed",
      "src/agent.mjs:4 has a syntax error: Unexpected token '='",
      "Correct line 4 of src/agent.mjs and save the file.",
    ],
  );
  // In a file that it loads, Node does not say which one: the command does.
  assert.deepEqual(
    await fails(
      t,
      { "src/agent.mjs": `import "./tools.mjs";\n${graph()}`, "src/tools.mjs": "const b = = 2;\n" },
      "./src/agent.mjs",
    ),
    [
      "module_failed",
      "SyntaxError (src/agent.mjs)",
      "src/agent.mjs stopped it. To see the whole error, run `node src/agent.mjs`. Repair the cause and save the file.",
    ],
  );
  // A text that is not JSON is a fault while the file runs, not a typing error in it.
  const [, message] = await fails(
    t,
    { "src/agent.mjs": `${graph()}JSON.parse("{");\n` },
    "./src/agent.mjs",
  );
  assert.equal(
    message,
    "SyntaxError: the text is not valid JSON, line 1 column 2 (src/agent.mjs:4)",
  );
});

test("an export that is not there, and one that is no compiled graph", async (t) => {
  const files = {
    "src/agent.ts": `${graph()}export const settings = { a: 1 };\nexport const make = () => graph;\n`,
  };
  const name = "Write the name of a compiled graph of that file in langgraph.json and save.";
  assert.deepEqual(await fails(t, files, "./src/agent.ts", "agent"), [
    "export_not_found",
    "`agent` in src/agent.ts does not exist",
    name,
  ]);
  assert.deepEqual(await fails(t, files, "./src/agent.ts", "settings"), [
    "kind_mismatch",
    "`settings` in src/agent.ts is not a compiled graph",
    name,
  ]);
  assert.deepEqual(await fails(t, files, "./src/agent.ts", "builder"), [
    "kind_mismatch",
    "`builder` in src/agent.ts is a StateGraph that is not compiled",
    "Name the result of its compile() in langgraph.json and save.",
  ]);
  assert.deepEqual(await fails(t, files, "./src/agent.ts", "make"), [
    "kind_mismatch",
    "`make` in src/agent.ts is a function, not a compiled graph",
    "Export the graph that it returns, write the name of that export in langgraph.json and save.",
  ]);
});

test("a graph with a checkpointer or pauses of its own", async (t) => {
  assert.deepEqual(await fails(t, { "src/agent.ts": graph("{ checkpointer: {} }") }), [
    "module_failed",
    "`graph` in src/agent.ts is compiled with a checkpointer of its own",
    "Compile it without one and save: Omega keeps the state of its threads.",
  ]);
  for (const pause of ["{ interruptBefore: ['a'] }", "{ interruptAfter: ['a'] }"]) {
    assert.deepEqual(await fails(t, { "src/agent.ts": graph(pause) }), [
      "module_failed",
      "`graph` in src/agent.ts is compiled with pauses (interruptBefore, interruptAfter)",
      "Compile it without them and save: Omega runs a JavaScript graph without pauses.",
    ]);
  }
});

test("a graph of another copy of the package", async (t) => {
  const root = await project(t, {
    "src/agent.ts": "export { graph } from './inner/graph.mjs';\n",
    "src/inner/graph.mjs": graph(),
  });
  await install(root, "src/inner/node_modules");
  const error = await load(root, "./src/agent.ts", "graph").catch((reason) => reason);
  assert.deepEqual(graphFailure(error, root, "./src/agent.ts", "graph").loadError, {
    code: "kind_mismatch",
    message:
      "`graph` in src/agent.ts is made with another copy of @langchain/langgraph than the one this project has",
    hint: 'Look at "npm ls @langchain/langgraph": the project may hold the package twice.',
  });
});

test("a package or a file that is not there, a fault while it loads and a key", async (t) => {
  assert.deepEqual(await fails(t, { "src/agent.ts": `import "not-installed-here";\n${graph()}` }), [
    "module_failed",
    "Error: Cannot find the package 'not-installed-here' (src/agent.ts)",
    "Install not-installed-here in the project, for example with npm install, then save src/agent.ts.",
  ]);
  // A short name of tsconfig.json: Node reads "@/lib" as a package, and nobody can install one of that name.
  assert.deepEqual(await fails(t, { "src/agent.ts": `import "@/lib/tools";\n${graph()}` }), [
    "module_failed",
    "Error: Cannot find '@/lib' (src/agent.ts)",
    'Omega does not follow the short names of tsconfig.json ("paths"). Write the path of the file in the import in src/agent.ts, for example ./tools.js, and save the file.',
  ]);
  assert.deepEqual(await fails(t, { "src/agent.ts": `import "./tools.js";\n${graph()}` }), [
    "module_failed",
    "Error: Cannot find the file 'src/tools.js' (src/agent.ts)",
    "Correct the import in src/agent.ts and save the file.",
  ]);
  const [code, message, hint] = await fails(t, {
    "src/agent.ts": `${graph()}throw new TypeError("password hunter2");\n`,
  });
  assert.equal(code, "module_failed");
  assert.equal(message, "TypeError (src/agent.ts:4)");
  assert.match(hint, /^Line 4 of src\/agent\.ts stopped it\./);
  assert.doesNotMatch(message + hint, /hunter/);
  const root = await project(t, {
    "src/agent.ts": `${graph()}throw new Error("SEARCH_API_KEY is not set");\n`,
  });
  const error = await load(root, "./src/agent.ts", "graph").catch((reason) => reason);
  const failed = graphFailure(error, root, "./src/agent.ts", "graph");
  assert.equal(failed.name, "SEARCH_API_KEY");
  assert.equal(failed.loadError.hint, "src/agent.ts line 4 needs SEARCH_API_KEY.");
});

test("a fault without a place in the project has no words of its own", async (t) => {
  assert.equal(
    graphFailure(new Error("hunter2"), await workspace(t), "./src/agent.ts", "graph"),
    undefined,
  );
});

test("a graph of a CommonJS project opens, by the build of the package that the project loaded", async (t) => {
  for (const type of ["commonjs", undefined]) {
    const root = await project(t, { "src/agent.cts": graph(), "src/plain.ts": graph() }, { type });
    for (const file of ["./src/agent.cts", "./src/plain.ts"])
      assert.deepEqual([...(await load(root, file, "graph")).keys()], ["agent"], `${type} ${file}`);
    // What it refuses there it refuses in the same words.
    const own = await project(t, { "src/agent.ts": graph("{ checkpointer: {} }") }, { type });
    const error = await load(own, "./src/agent.ts", "graph").catch((reason) => reason);
    assert.match(
      graphFailure(error, own, "./src/agent.ts", "graph").loadError.message,
      /a checkpointer of its own$/,
    );
  }
});

test("the files of a CommonJS project find each other as its compiler has them", async (t) => {
  for (const from of ["./state.js", "./state", "./parts/index.js", "./parts"]) {
    const root = await project(
      t,
      {
        "src/agent.ts": `import { name } from "${from}";\n${graph("{ name }")}`,
        "src/state.ts": 'export const name: string = "one";\n',
        "src/parts/index.ts": 'export { name } from "../state.js";\n',
      },
      { type: "commonjs" },
    );
    const entry = (await load(root, "./src/agent.ts", "graph")).get("agent");
    assert.equal(entry.agent.name, "one", from);
  }
  // Never through a link, and a file that is not there is named as before.
  const root = await project(
    t,
    { "src/agent.ts": `import "./gone.js";\n${graph()}` },
    { type: "commonjs" },
  );
  const error = await load(root, "./src/agent.ts", "graph").catch((reason) => reason);
  assert.equal(
    graphFailure(error, root, "./src/agent.ts", "graph").loadError.message,
    "Error: Cannot find the file './gone.js' (src/agent.ts)",
  );
});

test("a package that has no CommonJS build changes nothing", async (t) => {
  const root = await project(t, { "src/agent.ts": graph() }, { options: { required: false } });
  assert.deepEqual([...(await load(root, "./src/agent.ts", "graph")).keys()], ["agent"]);
});

test("the process says the reason, and names the key in requiredEnv for the host", async (t) => {
  const describe = async (files, exported = "graph") => {
    const runtime = await startRuntime(t, {
      projectRoot: await project(t, files),
      target: ["--langgraph", "agent", "./src/agent.ts", exported],
    });
    const [entry] = (await (await runtime.http(`${api}/describe`)).json()).entries;
    await runtime.close();
    return entry;
  };
  const missing = await describe({ "src/agent.ts": graph() }, "agent");
  assert.equal(missing.id, "agent");
  assert.equal(missing.loadError.code, "export_not_found");
  assert.equal(missing.loadError.message, "`agent` in src/agent.ts does not exist");
  assert.deepEqual(missing.requiredEnv, []);
  const key = await describe({
    "src/agent.ts": `${graph()}throw new Error("Set SEARCH_API_KEY");\n`,
  });
  assert.deepEqual(key.requiredEnv, ["SEARCH_API_KEY"]);
  assert.equal(key.loadError.hint, "src/agent.ts line 4 needs SEARCH_API_KEY.");
  assert.equal((await describe({ "src/agent.ts": graph() })).loadError, undefined);
});
