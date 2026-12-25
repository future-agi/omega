// What is said about a Node project that does not load: the kind of the error with its place, one step, and the key that it asked for by its name.
// Nothing of the error's own text is said, because it can hold what the project read.
import { readFileSync } from "node:fs";
import assert from "node:assert/strict";
import path from "node:path";
import test from "node:test";
import { errorLine, loadFailure } from "../src/load-failure.mjs";
import { put, requireRegistry, workspace } from "./helpers.mjs";

const sdk =
  "export class NativeAgent {}\nexport const client = () => { throw new Error('The OPENAI_API_KEY environment variable is missing or empty; either provide it, or pass an apiKey'); };\n";
async function failure(t, name, source, files = {}) {
  const root = await workspace(t),
    { discover } = await requireRegistry();
  await put(root, "package.json", '{"type":"module"}');
  await put(
    root,
    "node_modules/sdk/package.json",
    '{"name":"sdk","type":"module","exports":"./index.mjs"}',
  );
  await put(root, "node_modules/sdk/index.mjs", sdk);
  for (const [file, text] of Object.entries({ [name]: source, ...files }))
    await put(root, file, text);
  const adapter = {
    ADAPTER_ID: "sdk",
    IMPORT_ROOTS: ["sdk"],
    find: () => [],
    run: async function* () {},
  };
  const error = await discover(root, [adapter]).then(
    () => assert.fail("the project must not load"),
    (reason) => reason,
  );
  return { error, root, ...loadFailure(error, root) };
}
async function fails(t, name, source, files) {
  const { loadError, name: asked } = await failure(t, name, source, files);
  assert.equal(loadError.code, "discovery_failed");
  return [loadError.message, loadError.hint, asked];
}
const stopped = (line, file, run = file) =>
  `Line ${line} of ${file} stopped it. To see the whole error, run \`node ${run}\`. Repair the cause and save the file.`;
async function withEnvironment(values, action) {
  const saved = Object.keys(values).map((name) => [name, process.env[name]]);
  for (const [name, value] of Object.entries(values))
    if (value === undefined) delete process.env[name];
    else process.env[name] = value;
  try {
    return await action();
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

test("a typing error says that it is one, with its line", async (t) => {
  assert.deepEqual(await fails(t, "agent.mjs", "import 'sdk';\nconst agent = = 1;\n"), [
    "agent.mjs:2 has a syntax error: Unexpected token '='",
    "Correct line 2 of agent.mjs and save the file.",
    undefined,
  ]);
  const [message, hint] = await fails(
    t,
    "agent.ts",
    "import 'sdk';\nconst a: number = 1;\nconst b: = 2;\n",
  );
  assert.match(message, /^agent\.ts:3 has a syntax error/);
  assert.equal(hint, "Correct line 3 of agent.ts and save the file.");
});

test("a syntax error names no word of the source", async (t) => {
  for (const [file, line] of [
    ["agent.mjs", "const key = hunter2 value;"],
    ["agent.mjs", "const key = client 'hunter2';"],
    ["agent.mjs", "const key = /(hunter2/;"],
    ["agent.mjs", "const hunter2 = 1; const hunter2 = 2;"],
    ["agent.mjs", "class A { x() { return this.#hunter2; } }"],
    ["agent.ts", "const key: string = client 'hunter2';"],
    ["agent.ts", "const key: any = { password: 'hunter2' token: 'hunter3' };"],
    ["agent.ts", "const key: RegExp = /(hunter2/;"],
  ]) {
    const [message, hint] = await fails(t, file, `import 'sdk';\n${line}\n`);
    // For a pattern in a TypeScript file Node says no line.
    assert.match(message, /^agent\.(?:mjs|ts)(?::2)? has a syntax error/, line);
    assert.doesNotMatch(message + hint, /hunter|value/, line);
  }
});

test("a package and a file that are not there", async (t) => {
  assert.deepEqual(await fails(t, "agent.mjs", "import 'sdk';\nimport 'not-installed-here';\n"), [
    "Error: Cannot find the package 'not-installed-here' (agent.mjs)",
    "Install not-installed-here in the project, for example with npm install, then save agent.mjs.",
    undefined,
  ]);
  const [message, hint] = await fails(t, "agent.mjs", "import 'sdk';\nimport './tools.mjs';\n");
  assert.equal(message, "Error: Cannot find the file 'tools.mjs' (agent.mjs)");
  assert.equal(hint, "Correct the import in agent.mjs and save the file.");
  assert.equal(
    (
      await fails(
        t,
        "agent.mjs",
        "import 'sdk';\nimport { search } from './tools.mjs';\nsearch;\n",
        {
          "tools.mjs": "export const find = 1;\n",
        },
      )
    )[0],
    "agent.mjs:2 has a syntax error: The requested module './tools.mjs' does not provide an export named 'search'",
  );
});

// npm has Omega's packages under their published names; the short ones belong to somebody else there.
test("a package of Omega that is not there", async (t) => {
  const { names, ship } = JSON.parse(
    readFileSync(new URL("../../../release/distribution.json", import.meta.url), "utf8"),
  );
  // Made here, because a folder of this repository has some of them.
  const root = await workspace(t);
  await put(root, "agent.mjs", "");
  const hint = (name) =>
    loadFailure(
      Object.assign(
        new Error(`Cannot find package '${name}' imported from ${path.join(root, "agent.mjs")}`),
        { code: "ERR_MODULE_NOT_FOUND" },
      ),
      root,
    ).loadError.hint;
  assert.equal(
    hint("@omega/core"),
    'Install it in the project with npm install "@omega/core@npm:@future-agi/omega-core@^1", then save agent.mjs.',
  );
  for (const name of ship.libraries)
    assert.ok(
      hint(name).includes(
        `npm install "${name}@npm:${name.replace("@omega/", `${names.npm}-`)}@^1"`,
      ),
      name,
    );
  for (const name of [ship.cli, "@omega/no-such-package"])
    assert.equal(
      hint(name),
      `Omega does not publish ${name}, and a package that npm has under this name is not Omega's. Correct the import in agent.mjs and save the file.`,
    );
});

test("a key that a library asks for, at the last line of the project", async (t) => {
  await withEnvironment({ OPENAI_API_KEY: undefined }, async () => {
    assert.deepEqual(
      await fails(
        t,
        "agent.ts",
        "import { client } from 'sdk';\nimport { model } from './model.ts';\nexport const agent = model;\nclient;\n",
        {
          "model.ts": "import { client } from 'sdk';\nexport const model: unknown = client();\n",
        },
      ),
      ["Error (model.ts:2)", "model.ts line 2 needs OPENAI_API_KEY.", "OPENAI_API_KEY"],
    );
  });
});

// What the project read is `hunter2`, wherever it stands in the error.
const READ = {
  "its own text": "throw new Error('refused hunter2');",
  "a second line": "throw new Error('refused\\n  hunter2');",
  "a class of its own": "class Refused extends Error {}\nthrow new Refused('hunter2');",
  "a setting": "throw new Error('settings: ' + JSON.stringify({ password: 'hunter2' }));",
  "an address": "throw new Error('no answer from postgres://me:hunter2@host.example/db');",
  "a name that is set": "throw Object.assign(new Error('no'), { name: 'refused hunter2' });",
  "a code that is set": "throw Object.assign(new Error('no'), { code: 'hunter2' });",
  "a thrown text": "throw 'hunter2';",
  "a thrown object": "throw { message: 'hunter2' };",
  "a cause": "throw new Error('no', { cause: new Error('hunter2') });",
  "a whole number": "BigInt('hunter2');",
  "a pattern": "new RegExp('(hunter2');",
  "a link": "new URL('hunter2');",
  "a request": "await fetch('hunter2');",
  "a header": "new Headers({ key: 'hunter2\\nsecond' });",
  "an argument": "setTimeout('hunter2');",
  "a command":
    "(await import('node:child_process')).execFileSync('false', ['hunter2'], { stdio: 'ignore' });",
  "a file that is not there": "(await import('node:fs')).readFileSync('/hunter2/none');",
  "a check": "(await import('node:assert')).equal('hunter2', 'other');",
};
test("nothing that the project read is said, wherever it stands in the error", async (t) => {
  for (const [kind, source] of Object.entries(READ)) {
    const { error, loadError } = await failure(t, "agent.mjs", `import 'sdk';\n${source}\n`);
    assert.match(loadError.message, /^[A-Z]\w*(?:: [A-Z_]+)? \(agent\.mjs(?::\d)?\)$/, kind);
    assert.match(
      loadError.hint,
      /stopped it\. To see the whole error, run `node agent\.mjs`\./,
      kind,
    );
    assert.doesNotMatch(JSON.stringify(loadError) + errorLine(error), /hunter2/, kind);
  }
});

test("the fault that the system names is said by its code", async (t) => {
  assert.deepEqual(
    await fails(
      t,
      "agent.mjs",
      "import 'sdk';\nimport { readFileSync } from 'node:fs';\nreadFileSync('none.txt');\n",
    ),
    ["Error: ENOENT (agent.mjs:3)", stopped(3, "agent.mjs"), undefined],
  );
  // A refused connection has no line of the project on its stack.
  const [message, hint] = await fails(
    t,
    "agent.mjs",
    "import 'sdk';\nimport net from 'node:net';\nawait new Promise((_, no) => net.connect(1, '127.0.0.1').on('error', no));\n",
  );
  assert.equal(message, "Error: ECONNREFUSED (agent.mjs)");
  assert.equal(
    hint,
    "agent.mjs stopped it. To see the whole error, run `node agent.mjs`. Repair the cause and save the file.",
  );
});

test("the command names the file that Omega loads, not the one that failed", async (t) => {
  const [message, hint] = await fails(
    t,
    "src/agent.mjs",
    "import 'sdk';\nimport './library.mjs';\n",
    { "src/library.mjs": "throw new Error('no');\n" },
  );
  assert.equal(message, "Error (src/library.mjs:1)");
  assert.equal(hint, stopped(1, "src/library.mjs", "src/agent.mjs"));
});

test("a text that is not JSON is named with its place", async (t) => {
  const read =
    "import 'sdk';\nimport { readFileSync } from 'node:fs';\nJSON.parse(readFileSync(new URL('config.json', import.meta.url), 'utf8'));\n";
  for (const text of [
    '{"key": made-up-password}',
    '{\n  "key": "hunter2-value",\n  oops\n}',
    '{"key": "hunter2-value"',
    "",
  ]) {
    const [message, hint] = await fails(t, "agent.mjs", read, { "config.json": text });
    assert.match(
      message,
      /^SyntaxError: the text is not valid JSON(?:, (?:position \d+|line \d+ column \d+))? \(agent\.mjs:3\)$/,
      text,
    );
    assert.equal(hint, stopped(3, "agent.mjs"));
  }
});

test("a key, or a value of the environment, in the name of a folder is masked", async (t) => {
  // Made-up, in parts: a scan of the repository looks for whole ones.
  const folder = ["gh", "p_", "abcdefghij1234567890"].join("");
  const [message, hint] = await fails(
    t,
    `${folder}/agent.mjs`,
    "import 'sdk';\nthrow new Error('no');\n",
  );
  assert.equal(message, "Error ([redacted]/agent.mjs:2)");
  assert.equal(hint, stopped(2, "[redacted]/agent.mjs"));
  await withEnvironment({ DEMO_TOKEN: "folder_secret1" }, async () => {
    assert.doesNotMatch(
      (await fails(t, "folder_secret1/agent.mjs", "import 'sdk';\nthrow 1;\n")).join(" "),
      /folder_secret1/,
    );
  });
});

test("a project that changes how patterns replace does not turn the masking off", async (t) => {
  const folder = ["gh", "p_", "abcdefghij1234567890"].join(""),
    replace = RegExp.prototype[Symbol.replace];
  const { error, root } = await failure(t, `${folder}/agent.mjs`, "import 'sdk';\nthrow 1;\n");
  RegExp.prototype[Symbol.replace] = (text) => text;
  let said;
  try {
    said = loadFailure(error, root).loadError.message;
  } finally {
    RegExp.prototype[Symbol.replace] = replace;
  }
  assert.equal(said, `Error ([redacted]${path.posix.sep}agent.mjs)`);
});

test("a fault outside the project stays unnamed", async (t) => {
  assert.deepEqual(loadFailure(new TypeError("Invalid adapter contract"), await workspace(t)), {
    loadError: { code: "discovery_failed", message: "Adapter discovery failed", hint: null },
  });
});
