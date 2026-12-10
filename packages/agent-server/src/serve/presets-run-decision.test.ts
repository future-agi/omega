// A caller who may not read an assistant's (preset's) details cannot run with it on any path that starts a run: the Studio run
// routes, a thread run, a stream, a batch, a rerun, a fork, a chat turn, the LangGraph `assistant_id` routes and crons, the MCP and
// A2A assistant routes and a schedule run now. Each refusal is the answer that path gives for an unknown assistant, and an entry
// default the caller cannot read is not picked up by any of them. A caller with many hidden presets still starts a run that uses
// none. Through the real serve front, proxy, Studio worker and SQLite store; header identities are deterministic test credentials.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-presets-run-decision-token-00000000000";
const HIDDEN = "preset_00000000-0000-4000-8000-0000000000a1";
const UNKNOWN = "preset_00000000-0000-4000-8000-0000000000f9";
const at = "2026-01-01T00:00:00.000Z";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

// `blind` may list assistants but not read their details; `reader` may do both.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'reader' }),
    auth: { assistants: request => {
      if (request.principal.id === 'blind' && request.action === 'read') return { allow: false, status: 403, reason: 'No assistant read.' };
      return { allow: true };
    } }
  };
`;

type Call = (method: string, pathname: string, user: string, body?: unknown, headers?: Record<string, string>) => Promise<{ status: number; text: string; type: string | null }>;

async function fixture(options: { makeDefault?: boolean; extraHidden?: number } = {}): Promise<Call> {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "presets-run-decision-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const manifest = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8")) as Record<string, unknown>;
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...manifest, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  seed.presets.create({ id: HIDDEN, entryId: "greet", name: "Secret assistant", description: "d", config: { metadata: { team: "secret" } }, note: null,
    makeDefault: options.makeDefault === true, at });
  for (let index = 0; index < (options.extraHidden ?? 0); index += 1) {
    seed.presets.create({ id: `preset_00000000-0000-4000-8000-${String(index).padStart(12, "0")}`, entryId: "greet", name: `Hidden ${index}`, description: null,
      config: { metadata: { team: "many" } }, note: null, makeDefault: false, at });
  }
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  return async (method, pathname, user, body, headers = {}) => {
    const response = await fetch(server.url + pathname, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    return { status: response.status, text: await response.text(), type: response.headers.get("content-type") };
  };
}

/** The hidden assistant's answer must be the unknown one's, byte for byte, with the id substituted; it never names the assistant. */
async function sameAsUnknown(row: string, send: (id: string) => Promise<{ status: number; text: string; type: string | null }>): Promise<void> {
  const hidden = await send(HIDDEN), unknown = await send(UNKNOWN);
  expect([row, hidden.status, hidden.type, hidden.text]).toEqual([row, unknown.status, unknown.type, unknown.text.replaceAll(UNKNOWN, HIDDEN)]);
  // A refusal is an HTTP error, or (A2A JSON-RPC) a 200 whose body is a JSON-RPC error object.
  const refused = hidden.status >= 400 || (hidden.text.startsWith("{") && json(hidden.text).error !== undefined);
  expect([row, refused]).toEqual([row, true]);
  expect([row, /Secret assistant|"team"/.test(hidden.text)]).toEqual([row, false]);
}

const json = (text: string) => JSON.parse(text) as Record<string, unknown>;
const mcpCall = (name: string) => ({ jsonrpc: "2.0", id: 1, method: "tools/call", params: { name, arguments: { input: "Ada" } } });
const a2aSend = { jsonrpc: "2.0", id: 7, method: "message/send", params: { message: { kind: "message", role: "user", messageId: "m1", parts: [{ kind: "text", text: "Ada" }] } } };
const MCP = { accept: "application/json, text/event-stream" };

/** Every run the store holds, as the reader sees them: none may have run with the hidden preset unless the reader started it. */
async function runsWithHidden(call: Call): Promise<number> {
  const list = await call("GET", "/studio/v1/runs?limit=100", "reader");
  expect(list.status).toBe(200);
  let count = 0;
  for (const run of (json(list.text).runs ?? []) as Array<{ id: string }>) {
    const view = await call("GET", `/studio/v1/runs/${encodeURIComponent(run.id)}`, "reader");
    if (view.text.includes(HIDDEN)) count += 1;
  }
  return count;
}

describe("a caller who cannot read an assistant cannot run it on any path", () => {
  it("Studio run routes: createRun, createRunStream, createRunBatch, createThreadRun and createThreadRunStream refuse as for an unknown id", { timeout: 120_000 }, async () => {
    const call = await fixture();
    await sameAsUnknown("createRun", id => call("POST", "/studio/v1/runs", "blind", { entry: "greet", input: "Ada", preset: { id } }));
    await sameAsUnknown("createRunStream", id => call("POST", "/studio/v1/runs/stream", "blind", { entry: "greet", input: "Ada", preset: { id } }));
    await sameAsUnknown("createRunBatch", id => call("POST", "/studio/v1/runs/batch", "blind", { runs: [{ entry: "greet", input: "Ada", preset: { id } }] }));
    const thread = json((await call("POST", "/studio/v1/threads", "blind", { entryId: "greet" })).text).id as string;
    await sameAsUnknown("createThreadRun", id => call("POST", `/studio/v1/threads/${thread}/runs`, "blind", { input: "Ada", preset: { id } }));
    await sameAsUnknown("createThreadRunStream", id => call("POST", `/studio/v1/threads/${thread}/runs/stream`, "blind", { input: "Ada", preset: { id } }));
    expect(await runsWithHidden(call)).toBe(0);
  });

  it("rerunRun: a run that used the hidden assistant is not run again by a caller who cannot read it", { timeout: 120_000 }, async () => {
    const call = await fixture();
    const ran = await call("POST", "/studio/v1/runs", "reader", { entry: "greet", input: "Ada", preset: { id: HIDDEN } });
    expect(ran.status).toBe(200);
    const rerun = await call("POST", `/studio/v1/runs/${json(ran.text).id as string}/rerun`, "blind", {});
    expect([rerun.status, (json(rerun.text).error as { code?: string } | undefined)?.code]).toEqual([404, "preset_not_found"]);
    expect(rerun.text).not.toMatch(/Secret assistant|"team"/);
    expect(await runsWithHidden(call)).toBe(1);
  });

  it("forkRun: a fork that names the hidden assistant refuses as for an unknown id", { timeout: 120_000 }, async () => {
    const call = await fixture();
    const thread = json((await call("POST", "/studio/v1/threads", "reader", { entryId: "greet" })).text).id as string;
    const ran = await call("POST", `/studio/v1/threads/${thread}/runs`, "reader", { input: "Ada", preset: null });
    expect(ran.status).toBe(200);
    const view = json(ran.text);
    const checkpoint = (json((await call("GET", `/studio/v1/runs/${view.id as string}`, "reader")).text).checkpoints as Array<{ id: string }>)[0]!.id;
    await sameAsUnknown("forkRun", id => call("POST", `/studio/v1/runs/${view.id as string}/fork`, "blind", { checkpointId: checkpoint, preset: { id }, acknowledgeDrift: true }));
    expect(await runsWithHidden(call)).toBe(0);
  });

  it("forkRun: a fork that names no assistant decides on the run's own assistant, so a caller who cannot read it is refused as for an unknown id", { timeout: 120_000 }, async () => {
    const call = await fixture();
    const thread = json((await call("POST", "/studio/v1/threads", "reader", { entryId: "greet" })).text).id as string;
    const ran = await call("POST", `/studio/v1/threads/${thread}/runs`, "reader", { input: "Ada", preset: { id: HIDDEN } });
    expect(ran.status).toBe(200);
    const runId = json(ran.text).id as string;
    const checkpoint = (json((await call("GET", `/studio/v1/runs/${runId}`, "reader")).text).checkpoints as Array<{ id: string }>)[0]!.id;
    const fork = { checkpointId: checkpoint, acknowledgeDrift: true };
    const hidden = await call("POST", `/studio/v1/runs/${runId}/fork`, "blind", fork);
    const unknown = await call("POST", `/studio/v1/runs/${runId}/fork`, "blind", { ...fork, preset: { id: UNKNOWN } });
    expect([hidden.status, hidden.type, hidden.text]).toEqual([unknown.status, unknown.type, unknown.text.replaceAll(UNKNOWN, HIDDEN)]);
    expect([hidden.status, (json(hidden.text).error as { code?: string } | undefined)?.code]).toEqual([404, "preset_not_found"]);
    expect(hidden.text).not.toMatch(/Secret assistant|"team"/);
    expect(await runsWithHidden(call)).toBe(1);
    const reader = await call("POST", `/studio/v1/runs/${runId}/fork`, "reader", fork);
    expect(reader.status).toBe(201);
    expect(await runsWithHidden(call)).toBe(2);
  });

  it("sendChatMessage: a chat turn that names the hidden assistant refuses as for an unknown id", { timeout: 120_000 }, async () => {
    const call = await fixture();
    const thread = json((await call("POST", "/studio/v1/threads", "blind", { entryId: "greet" })).text).id as string;
    await sameAsUnknown("sendChatMessage", id => call("POST", `/studio/v1/threads/${thread}/chat/messages`, "blind", { message: "Ada", preset: { id } }));
    expect(await runsWithHidden(call)).toBe(0);
  });

  it("LangGraph assistant_id: /runs/wait, /runs/stream, a thread run and a cron refuse as for an unknown assistant", { timeout: 120_000 }, async () => {
    const call = await fixture();
    await sameAsUnknown("LangGraph /runs/wait", id => call("POST", "/runs/wait", "blind", { assistant_id: id, input: { input: "Ada" } }));
    await sameAsUnknown("LangGraph /runs/stream", id => call("POST", "/runs/stream", "blind", { assistant_id: id, input: { input: "Ada" } }));
    const thread = json((await call("POST", "/threads", "blind", {})).text).thread_id as string;
    await sameAsUnknown("LangGraph /threads/{thread_id}/runs", id => call("POST", `/threads/${thread}/runs`, "blind", { assistant_id: id, input: { input: "Ada" } }));
    await sameAsUnknown("LangGraph /runs/crons", id => call("POST", "/runs/crons", "blind", { assistant_id: id, schedule: "0 0 1 1 *", input: { input: "Ada" } }));
    expect(await runsWithHidden(call)).toBe(0);
  });

  it("MCP and A2A: the hidden assistant's own routes refuse as for an unknown assistant", { timeout: 120_000 }, async () => {
    const call = await fixture();
    await sameAsUnknown("MCP tools/call", id => call("POST", "/mcp", "blind", mcpCall(id), MCP));
    await sameAsUnknown("A2A message/send", id => call("POST", `/a2a/${id}`, "blind", a2aSend));
    expect(await runsWithHidden(call)).toBe(0);
  });

  const defaultRows: Array<[string, (call: Call) => Promise<void>]> = [
    ["MCP tools/call on the entry", async call => { expect((await call("POST", "/mcp", "blind", mcpCall("greet"), MCP)).status).toBe(200); }],
    ["A2A message/send on the entry", async call => { expect((await call("POST", "/a2a/greet", "blind", a2aSend)).status).toBe(200); }],
    ["LangGraph /runs/wait on the graph", async call => { expect((await call("POST", "/runs/wait", "blind", { assistant_id: "greet", input: { input: "Ada" } })).status).toBe(200); }],
    ["Studio createRun with no preset", async call => { expect((await call("POST", "/studio/v1/runs", "blind", { entry: "greet", input: "Ada" })).status).toBe(200); }],
    ["a schedule run now", async call => {
      const cron = await call("POST", "/studio/v1/crons", "blind", { schedule: "0 0 1 1 *", entry: "greet", input: "Ada" });
      expect(cron.status).toBe(201);
      expect((await call("POST", `/studio/v1/crons/${json(cron.text).id as string}/run`, "blind", {})).status).toBe(202);
      await new Promise(resolve => setTimeout(resolve, 500));
    }]
  ];
  it.each(defaultRows)("an entry default the caller cannot read is not picked up: %s", { timeout: 120_000 }, async (_row, start) => {
    const call = await fixture({ makeDefault: true });
    await start(call);
    expect(await runsWithHidden(call)).toBe(0);
    // The reader's run does use it, so the default is there to be picked up.
    expect((await call("POST", "/studio/v1/runs", "reader", { entry: "greet", input: "Ada" })).text).toContain(HIDDEN);
  });

  it("a caller with 500 hidden assistants starts a run that uses none, and the reader starts one with a preset", { timeout: 120_000 }, async () => {
    const call = await fixture({ extraHidden: 500 });
    const none = await call("POST", "/studio/v1/runs", "blind", { entry: "greet", input: "Ada", preset: null });
    expect([none.status, none.text.includes("preset_visibility_unavailable")]).toEqual([200, false]);
    const plain = await call("POST", "/studio/v1/runs", "blind", { entry: "greet", input: "Ada" });
    expect(plain.status).toBe(200);
    const readable = await call("POST", "/studio/v1/runs", "reader", { entry: "greet", input: "Ada", preset: { id: HIDDEN } });
    expect([readable.status, readable.text.includes(HIDDEN)]).toEqual([200, true]);
  });

  it("a request that carries its own decision header is not trusted: the hidden assistant stays refused", { timeout: 120_000 }, async () => {
    const call = await fixture();
    const forged = JSON.stringify([{ id: HIDDEN, readable: true }]);
    const response = await call("POST", "/studio/v1/runs", "blind", { entry: "greet", input: "Ada", preset: { id: HIDDEN } }, { "x-omega-preset-decision": forged });
    expect(response.status).toBe(404);
    expect(await runsWithHidden(call)).toBe(0);
  });
});
