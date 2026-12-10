// A thread run command with `Prefer: respond-early`, through the serve front with a custom auth module (loopback only): the
// response head arrives while the run goes on, names the run that carries on (Content-Location), and the receipt id it
// carries, when it carries one, is a receipt the authorised caller can list. Another user reads the same hidden 404 on that
// run, and does not see the receipt. Real front server, Studio, worker and SQLite; the bridge entry is the bridge package's
// fake-bridge.mjs (an omega-bridge/1 simulation, NOT a Python/LangGraph run) and the native entry is a deterministic wait workflow.
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { connect } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import type { StudioReceiptList } from "@omega/studio-protocol";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const FAKE_BRIDGE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const TOKEN = "synthetic-command-early-head-token-0000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (request.operationId === 'listReceipts') return { allow: true, filter: { owner: user } };
      const context = request.resourceContext;
      if (context !== undefined && (context.kind === 'thread' || context.kind === 'run')) {
        const owned = (context.state === 'found' || context.state === 'linked') && context.metadata.owner === user;
        return owned ? { allow: true } : { allow: false, status: 404, reason: 'No such resource here' };
      }
      return { allow: true };
    } }
  };
`;

async function fixture() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "command-early-head-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await writeFile(path.join(dir, "agent.mjs"), await readFile(FAKE_BRIDGE, "utf8"));
  await writeFile(path.join(dir, "ask.mjs"), `
    import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
    export const workflow = defineWorkflow({
      id: "ask", name: "Ask",
      steps: [inputStep("input"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }), outputStep("final")],
      edges: [workflowEdge("input", "ask"), workflowEdge("ask", "final")]
    });
    export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
  `);
  const described = [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["message"], interrupts: true }];
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "ask", kind: "workflow", module: "./ask.mjs", export: "workflow" }],
    bridge: { command: [process.execPath, "agent.mjs", "--entries", JSON.stringify(described)] },
    auth: { path: "./auth.mjs:auth" }
  }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" } });
  cleanups.push(() => server.close());
  const call = (method: string, pathname: string, user: string, body?: unknown, extra: Record<string, string> = {}) => fetch(server.url + pathname, {
    method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...extra },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(30_000)
  });
  // The whole HTTP response as the socket carries it: status line, header lines in order, blank line and body.
  const rawGet = (pathname: string, user: string) => new Promise<string>((resolve, reject) => {
    const { hostname, port } = new URL(server.url);
    const socket = connect(Number(port), hostname);
    let data = "";
    socket.setEncoding("utf8");
    socket.setTimeout(30_000, () => { socket.destroy(new Error("timed out reading the raw response")); });
    socket.on("data", chunk => { data += chunk; });
    socket.on("end", () => resolve(data));
    socket.on("error", reject);
    socket.write(`GET ${pathname} HTTP/1.1\r\nHost: ${hostname}:${port}\r\nAuthorization: Bearer ${TOKEN}\r\nX-Fixture-User: ${user}\r\nConnection: close\r\n\r\n`);
  });
  const waiting = async (user: string, entry: string, input: unknown) => {
    const created = await call("POST", "/studio/v1/threads", user, { entryId: entry });
    expect(created.status).toBe(201);
    const thread = (await created.json()).id as string;
    const started = await call("POST", `/studio/v1/threads/${encodeURIComponent(thread)}/runs`, user, { input });
    expect(started.status).toBe(200);
    const run = await started.json() as { id: string; status: string };
    expect(run.status).toBe("waiting");
    return { thread, run: run.id };
  };
  const receipts = async (user: string): Promise<StudioReceiptList> => {
    const listed = await call("GET", "/studio/v1/receipts", user);
    expect(listed.status).toBe(200);
    return await listed.json() as StudioReceiptList;
  };
  return { call, waiting, receipts, rawGet };
}

// Only the values that differ by nature are masked: the Date and a receipt id.
const masked = (response: string) => response.replace(/^date: .*$/gim, "date: <date>").replace(/^studio-receipt-id: .*$/gim, "studio-receipt-id: <id>");

/** Another user's read of `run` and any read of an unknown run answer with the same bytes: status line, headers and body. */
async function expectHidden(f: Awaited<ReturnType<typeof fixture>>, run: string) {
  const others = masked(await f.rawGet(`/studio/v1/runs/${encodeURIComponent(run)}`, "bob"));
  const unknown = masked(await f.rawGet("/studio/v1/runs/run-that-does-not-exist", "bob"));
  expect(others.startsWith("HTTP/1.1 404 Not Found\r\n")).toBe(true);
  expect(others).toBe(unknown);
}

async function earlyCommand(f: Awaited<ReturnType<typeof fixture>>, user: string, thread: string, run: string) {
  const response = await f.call("POST", `/studio/v1/threads/${encodeURIComponent(thread)}/runs`, user, { command: { resume: "yes" } }, { prefer: "respond-early" });
  expect(response.status).toBe(200);
  expect(response.headers.get("content-location")).toBe(`/studio/v1/runs/${run}`);
  expect(response.headers.get("studio-thread-id")).toBe(thread);
  expect(await response.json()).toMatchObject({ id: run, status: "succeeded" });
  return response.headers.get("studio-receipt-id");
}

it("a bridge command's early head names the run and a receipt the owner can list; another user sees neither", async () => {
  const f = await fixture();
  const { thread, run } = await f.waiting("alice", "graph", "please interrupt");
  const receiptId = await earlyCommand(f, "alice", thread, run);
  expect(receiptId).not.toBeNull();
  expect((await f.receipts("alice")).receipts.map(item => item.id)).toContain(receiptId);
  expect((await f.receipts("bob")).receipts.map(item => item.id)).not.toContain(receiptId);
  await expectHidden(f, run);
}, 60_000);

it("a native decision command's early head names the run; any receipt id it carries resolves for the owner, and another user sees no part of it", async () => {
  const f = await fixture();
  const { thread, run } = await f.waiting("alice", "ask", { question: "which plan?" });
  const receiptId = await earlyCommand(f, "alice", thread, run);
  // A decision receipts itself as interrupt.resolve under its own id: the head names no id of a receipt that is not written.
  expect(receiptId).toBeNull();
  const alice = await f.receipts("alice");
  expect(alice.receipts.some(item => item.operationId === "resolveInterrupt" || item.action === "interrupt.resolve")).toBe(true);
  const bob = await f.receipts("bob");
  expect(bob.receipts.filter(item => item.runId === run)).toEqual([]);
  await expectHidden(f, run);
}, 60_000);
