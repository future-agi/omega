// A server full of tool calls that wait for a person: it takes no new run, and it still takes the decisions, which are what
// frees it. A real `omega serve` server with an app exported as an object.
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it, vi } from "vitest";
import { startAgentServer } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve(maxConcurrentRuns: number) {
  const parent = path.join(REPO, ".omega", "run-limit-decisions");
  await mkdir(parent, { recursive: true });
  const root = await mkdtemp(path.join(parent, "project-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(
    path.join(root, "agent.ts"),
    `import { agent, createOmega, InMemoryTraceSink, tool } from "@omega/core";
const remove = tool({ name: "remove_file", description: "Remove a file.", annotations: { destructive: true },
  inputSchema: { type: "object", properties: { file: { type: "string" } }, required: ["file"] }, execute: async () => "removed" });
export const helper = agent({ id: "helper", name: "Helper", instructions: "Answer briefly.", model: "scripted", memory: false, tools: [remove] });
const scripted = { id: "scripted", supports: ["text", "tools"], generate: async ({ messages }) => {
  const last = messages.at(-1);
  if (last.role === "tool") return { content: "Finished: " + String(last.content) };
  return String(last.content).includes("remove") ? { content: "", toolCalls: [{ id: "call-1", name: "remove_file", arguments: { file: "a.txt" } }] } : { content: "Hello." };
} };
export const app = createOmega({ providers: [scripted], agents: [helper], trace: new InMemoryTraceSink() });
`,
  );
  await writeFile(
    path.join(root, "omega.studio.json"),
    JSON.stringify({
      name: "run-limit-decisions",
      entries: [{ id: "helper", kind: "agent", module: "./agent.ts", export: "helper" }],
    }),
  );
  const token = mintServeToken();
  const handle = await startAgentServer({
    projectPath: root,
    port: 0,
    token,
    storePath: path.join(root, "serve.sqlite"),
    env: { PATH: process.env.PATH ?? "" },
    workerExecArgv: [],
    maxConcurrentRuns,
  });
  cleanups.push(() => handle.close());
  const call = async (route: string, body?: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${handle.url}/studio/v1${route}`, {
      method: body === undefined ? "GET" : "POST",
      headers: {
        authorization: `Bearer ${token}`,
        "content-type": "application/json",
        ...headers,
      },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }),
    });
    return { status: response.status, body: await response.json() };
  };
  const start = (input: string) =>
    call("/runs", { entry: "helper", input }, { prefer: "respond-async" });
  /** Starts runs whose tool call waits, one per place, and answers with the approvals' ids. */
  const fill = async (): Promise<string[]> => {
    const ids: string[] = [];
    for (let place = 0; place < maxConcurrentRuns; place += 1) {
      expect((await start("remove it")).status).toBe(202);
      await vi.waitFor(
        async () => {
          const { approvals } = (await call("/approvals")).body;
          expect(approvals).toHaveLength(place + 1);
          for (const { id } of approvals) if (!ids.includes(id)) ids.push(id);
        },
        { timeout: 20_000 },
      );
    }
    const refused = await start("hello");
    expect([refused.status, refused.body.error.code]).toEqual([429, "server_overloaded"]);
    return ids;
  };
  const statuses = async () =>
    (await call("/runs")).body.runs.map((run: { status: string }) => run.status);
  return { call, start, fill, statuses };
}

it("takes a decision on either route while every place is held by a waiting call", async () => {
  const { call, start, fill, statuses } = await serve(2);
  const [first, second] = await fill();
  const approved = await call(`/approvals/${first}/decide`, { decision: "approve" });
  expect([approved.status, approved.body.approval?.status]).toEqual([200, "resolved"]);
  const denied = await call(`/interrupts/${second}/resolve`, { decision: "reject", reason: "no" });
  expect(denied.status).toBe(200);
  await vi.waitFor(async () => expect(await statuses()).toEqual(["succeeded", "succeeded"]), {
    timeout: 20_000,
  });
  expect((await start("hello")).status).toBe(202);
}, 90_000);

it("frees its only place when the one waiting call is decided", async () => {
  const { call, start, fill, statuses } = await serve(1);
  const [only] = await fill();
  expect((await call(`/approvals/${only}/decide`, { decision: "approve" })).status).toBe(200);
  await vi.waitFor(async () => expect(await statuses()).toEqual(["succeeded"]), {
    timeout: 20_000,
  });
  expect((await start("hello")).status).toBe(202);
}, 90_000);
