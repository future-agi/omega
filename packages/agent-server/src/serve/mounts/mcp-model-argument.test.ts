// A tool at the MCP address offers the argument `model` only where its entry takes one: Studio refuses a model for a
// workflow without an agent or with several. The project, the worker and the two models are run for real, no server is played.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";
import { takesModel } from "./mcp-assistants.js";

const TOKEN = Buffer.alloc(32, 54).toString("base64url");
let root: string;
let handle: Awaited<ReturnType<typeof startAgentServer>>;

beforeAll(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-mcp-model-"));
  const core = (file: string) =>
    JSON.stringify(new URL(`../../../../core/dist/${file}.js`, import.meta.url).href);
  await writeFile(
    path.join(root, "entry.mjs"),
    `
    import { agent, agentStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, workflowEdge } from ${core("index")};
    import { functionModel } from ${core("testing")};
    const providers = ["fixture:own", "fixture:other"].map((id) => functionModel({ id, respond: () => "from " + id }));
    const helper = (id) => agent({ id, name: id, model: "fixture:own", instructions: "Answer once.", memory: false });
    const line = (id, agents) => defineWorkflow({ id, name: id,
      steps: [inputStep("input"), ...agents.map((name, at) => agentStep("step" + at, helper(name))),
        outputStep("output", { inputFrom: agents.length === 0 ? "nodes.input.content" : "nodes.step" + (agents.length - 1) + ".content" })],
      edges: ["input", ...agents.map((_, at) => "step" + at)].map((from, at, all) => workflowEdge(from, all[at + 1] ?? "output")) });
    export const none = line("none", []), one = line("one", ["a"]), two = line("two", ["a", "b"]);
    export const app = createOmega({ providers, trace: new InMemoryTraceSink() });
  `,
  );
  const entries = ["none", "one", "two"].map((id) => ({
    id,
    kind: "workflow",
    module: "./entry.mjs",
    export: id,
    label: id,
    inputSchema: { type: "string" },
  }));
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({ name: "mcp-model", entries }),
  );
  handle = await startAgentServer({
    projectPath: root,
    host: "127.0.0.1",
    port: 0,
    token: TOKEN,
    storePath: path.join(root, "runs.sqlite"),
  });
}, 60_000);
afterAll(async () => {
  await handle?.close();
  await rm(root, { recursive: true, force: true });
});

async function rpc(method: string, params: unknown) {
  const response = await fetch(`${handle.url}/mcp`, {
    method: "POST",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" },
    body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
  });
  return {
    status: response.status,
    ...((await response.json()) as { result?: any; error?: unknown }),
  };
}
const call = async (name: string, model?: string) => {
  const answer = await rpc("tools/call", {
    name,
    arguments: { input: "hello", ...(model === undefined ? {} : { model }) },
  });
  expect(answer).toMatchObject({ status: 200, result: { isError: expect.any(Boolean) } });
  return { isError: answer.result.isError, text: answer.result.content[0].text as string };
};

it("is offered, with a word on when to leave it out, only by the entry with one agent", async () => {
  const { result } = await rpc("tools/list", {});
  const offers = result.tools.map(({ name, inputSchema }: any) => [
    name,
    Object.keys(inputSchema.properties),
  ]);
  expect(offers).toEqual([
    ["none", ["input"]],
    ["one", ["input", "model"]],
    ["two", ["input"]],
  ]);
  expect(result.tools[1].inputSchema.properties.model.description).toContain("Leave it out");
});

it("runs the entry with one agent on the model it names, and says to every other caller to leave it out", async () => {
  expect(await call("one", "fixture:other")).toEqual({
    isError: false,
    text: expect.stringContaining("from fixture:other"),
  });
  for (const name of ["none", "two"]) {
    const refused = await call(name, "fixture:other");
    expect(refused.isError).toBe(true);
    expect(JSON.parse(refused.text)).toEqual({
      code: "invalid_run",
      field: "model",
      message: "This tool takes no model. Call it again without the model argument.",
    });
  }
  for (const name of ["none", "one", "two"]) expect((await call(name)).isError).toBe(false);
});

it.each([
  [
    "one agent on two steps",
    true,
    [
      { agentId: "a", inline: false },
      { agentId: "a", inline: false },
    ],
  ],
  ["an agent that is a part of the graph", false, [{ agentId: "a", inline: true }]],
  ["options that this caller may not read", true, undefined],
])("an entry with %s: %s", async (_what, takes, agents) => {
  const client = {
    presets: async () => {
      if (agents === undefined) throw new Error("Operation not permitted");
      return { options: { agents } };
    },
  } as unknown as Parameters<typeof takesModel>[0];
  expect(await takesModel(client, { id: "entry", status: "ready" })).toBe(takes);
});
