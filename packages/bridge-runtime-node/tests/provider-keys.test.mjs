// Which keys a Node agent asks for: any provider's, except one the project loaded itself; the one its model stops for; and what a failed run says.
import assert from "node:assert/strict";
import test from "node:test";
import { errorLine, missingKey } from "../src/load-failure.mjs";
import * as langgraph from "../src/adapters/langgraph-js.ts";
import * as mastra from "../src/adapters/mastra.ts";
import * as vercel from "../src/adapters/vercel-ai.ts";
import { put, requireRegistry, workspace } from "./helpers.mjs";

const failed = Object.assign(
  new Error(
    "OpenAI API key is missing. Pass it using the 'apiKey' parameter or the OPENAI_API_KEY environment variable.",
  ),
  { name: "AI_LoadAPIKeyError" },
);
const model = {
  config: {
    headers: () => {
      if (!process.env.OPENAI_API_KEY) throw failed;
      return {};
    },
  },
};
async function withoutKeys(action) {
  const saved = ["OPENAI_API_KEY", "GROQ_API_KEY"].map((name) => [name, process.env[name]]);
  for (const [name] of saved) delete process.env[name];
  try {
    return await action();
  } finally {
    for (const [name, value] of saved)
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
  }
}

test("every framework that runs models of any provider says so", () => {
  for (const adapter of [langgraph, mastra, vercel])
    assert.equal(adapter.ANY_PROVIDER, true, adapter.ADAPTER_ID);
});

test("a key that the project loaded itself is not asked for, and a model without its key is named", async (t) => {
  await withoutKeys(async () => {
    const root = await workspace(t),
      { discover } = await requireRegistry();
    await put(root, "package.json", '{"type":"module"}');
    await put(
      root,
      "node_modules/ai/package.json",
      JSON.stringify({
        name: "ai",
        type: "module",
        exports: { ".": "./index.mjs", "./package.json": "./package.json" },
      }),
    );
    await put(
      root,
      "node_modules/ai/index.mjs",
      "export class ToolLoopAgent { constructor(settings) { this.settings = settings; } generate() {} stream() {} }\n",
    );
    await put(
      root,
      "agent.mjs",
      "import { ToolLoopAgent } from 'ai';\nprocess.env.GROQ_API_KEY = 'synthetic, from the project';\nexport const agent = new ToolLoopAgent({ model: globalThis.omegaModel });\n",
    );
    globalThis.omegaModel = model;
    const [[id, { entry }]] = [...(await discover(root, [vercel]))];
    assert.equal(id, "agent.agent");
    assert.equal(entry.anyProvider, true);
    assert.deepEqual(entry.ownEnv, { GROQ_API_KEY: null });
    assert.deepEqual(entry.missingEnv, ["OPENAI_API_KEY"]);
  });
});

test("only a model that stops for a key is without one", async () => {
  await withoutKeys(async () => {
    assert.equal(missingKey(model), "OPENAI_API_KEY");
    for (const other of [
      undefined,
      "openai/gpt",
      {},
      { config: {} },
      { config: { headers: {} } },
      {
        config: {
          headers: () => {
            throw new Error("something else");
          },
        },
      },
      {
        config: {
          headers: async () => {
            throw failed;
          },
        },
      },
    ])
      assert.equal(missingKey(other), undefined);
    process.env.OPENAI_API_KEY = "synthetic";
    assert.equal(missingKey(model), undefined);
  });
});

test("a failed Mastra run says it as well", async () => {
  const run = async (stream) => {
    const frames = [];
    for await (const frame of mastra.run({ stream }, "hello", {
      entryId: "agent",
      history: [],
      resume: null,
      contentLane: true,
    }))
      frames.push(frame);
    return frames;
  };
  const chunks = new ReadableStream({
    start(c) {
      c.enqueue({ type: "error", payload: { error: failed } });
      c.close();
    },
  });
  for (const stream of [
    async () => {
      throw failed;
    },
    async () => ({ fullStream: chunks, text: Promise.resolve(""), status: "failed" }),
  ])
    assert.deepEqual(
      (await withoutKeys(() => run(stream))).map(({ kind, message }) => [kind, message]),
      [["error", "Agent execution failed: AI_LoadAPIKeyError: OPENAI_API_KEY is not set"]],
    );
});

test("a failed run says its kind, the status and the missing key, and no text of the error", async () => {
  const run = async (stream) => {
    const frames = [];
    for await (const frame of vercel.run({ stream }, "hello", {
      history: [],
      resume: null,
      contentLane: true,
    }))
      frames.push(frame);
    return frames;
  };
  assert.deepEqual(
    await withoutKeys(() =>
      run(async () => {
        throw failed;
      }),
    ),
    [
      {
        kind: "error",
        code: "adapter_failed",
        message: "Agent execution failed: AI_LoadAPIKeyError: OPENAI_API_KEY is not set",
      },
    ],
  );
  const parts = new ReadableStream({
    start(c) {
      c.enqueue({
        type: "error",
        error: Object.assign(new Error("hunter2 was not found"), {
          name: "AI_APICallError",
          statusCode: 404,
        }),
      });
      c.close();
    },
  });
  assert.equal(
    (await run(async () => ({ fullStream: parts, text: Promise.resolve("") })))[0].message,
    "Agent execution failed: AI_APICallError: status 404",
  );
  assert.equal(
    (
      await run(async () => {
        throw undefined;
      })
    )[0].message,
    "Agent execution failed",
  );
  assert.equal(errorLine(new Error("Incorrect API key provided: hunter2")), "Error");
  assert.equal(
    errorLine(Object.assign(new Error("hunter2"), { name: "hunter2 text", code: "ECONNRESET" })),
    "Error: ECONNRESET",
  );
});
