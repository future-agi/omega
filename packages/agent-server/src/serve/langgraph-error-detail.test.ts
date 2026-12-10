// The LangGraph mount's error `detail` is a fixed, mount-authored text (a Studio error code or the request's own
// path id), never a header, a body value or Studio's message. Hidden authorization reads exactly like a real miss.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";
import * as translate from "./mounts/langgraph/translate.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-langgraph-detail-token-0000000000000000";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(authModule?: string) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "langgraph-detail-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  if (authModule !== undefined) {
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ entries: [
      { id: "greet", kind: "workflow", module: "./entries/greet.ts", export: "workflow" },
      { id: "wait", kind: "workflow", module: "./entries/wait.ts", export: "workflow" }
    ], auth: { path: "./auth.mjs:auth" } }));
    await writeFile(path.join(dir, "auth.mjs"), authModule);
  }
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = { "x-api-key": TOKEN }, raw?: string) => {
    const response = await fetch(server.url + route, {
      method, headers: { ...(body === undefined && raw === undefined ? {} : { "content-type": "application/json" }), ...headers },
      ...(raw !== undefined ? { body: raw } : body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  return { call };
}

describe("langgraphErrorDetail (pure)", () => {
  const { langgraphErrorDetail, LANGGRAPH_ERROR_DETAILS } = translate as unknown as {
    langgraphErrorDetail: (status: number, statusText: string, hint?: Record<string, unknown>) => string;
    LANGGRAPH_ERROR_DETAILS: Record<string, string>;
  };
  it("resolves a code, a path subject and a reason from fixed texts, and falls back to the status text", () => {
    expect(Object.isFrozen(LANGGRAPH_ERROR_DETAILS)).toBe(true);
    expect(langgraphErrorDetail(409, "Conflict", { code: "thread_busy" })).toContain("busy");
    expect(langgraphErrorDetail(409, "Conflict", { code: "thread_exists" })).toBe("Thread already exists.");
    expect(langgraphErrorDetail(404, "Not Found", { kind: "thread", id: "t-1" })).toBe("Thread t-1 not found");
    expect(langgraphErrorDetail(404, "Not Found", { kind: "run", id: "r-1" })).toBe("Run r-1 not found");
    expect(langgraphErrorDetail(404, "Not Found", { kind: "assistant", id: "a-1" })).toBe("Assistant a-1 not found");
    expect(langgraphErrorDetail(422, "Unprocessable Entity", { reason: "stream_mode must be a list of known modes" })).toBe("stream_mode must be a list of known modes");
    expect(langgraphErrorDetail(409, "Conflict", { code: "not_in_table" })).toBe("Conflict");
    expect(langgraphErrorDetail(409, "Conflict")).toBe("Conflict");
    expect(langgraphErrorDetail(500, "Internal Server Error", { code: "thread_busy", kind: "thread", id: "x" })).toBe("Internal Server Error");
  });
  it("LANGGRAPH-DETAIL-WEBHOOK-UNAVAILABLE: a 422 with the code answers the authored sentence, never Studio's message", () => {
    const detail = langgraphErrorDetail(422, "Unprocessable Entity", { code: "webhook_unavailable" });
    expect(detail).toBe("This deployment cannot deliver the webhook this request names; send it again with \"webhook\": null.");
    expect(langgraphErrorDetail(400, "Bad Request", { code: "webhook_unavailable" })).toBe("Bad Request");
  });
  it("drops an id longer than 256 characters or holding a control character", () => {
    for (const id of ["x".repeat(257), "a\nb", "a\u0000b", "a\u202Eb", "a\u200Bb"]) expect(langgraphErrorDetail(404, "Not Found", { kind: "thread", id })).toBe("Thread not found");
  });
});

describe("the mount's error details on a real server", () => {
  it("names the missing thread, assistant and run, the duplicate thread and the busy thread", { timeout: 120_000 }, async () => {
    const { call } = await serve();
    expect(await call("GET", "/threads/lg-missing")).toMatchObject({ status: 404, json: { detail: "Thread lg-missing not found" } });
    expect(await call("GET", "/assistants/no-such")).toMatchObject({ status: 404, json: { detail: "Assistant no-such not found" } });
    await call("POST", "/threads", { thread_id: "t-1" });
    await call("POST", "/threads", { thread_id: "t-2" });
    expect(await call("POST", "/threads", { thread_id: "t-1" })).toMatchObject({ status: 409, json: { detail: "Thread already exists." } });
    const run = await call("POST", "/threads/t-1/runs", { assistant_id: "greet", input: { name: "A" } });
    expect(run.status).toBe(200);
    expect(await call("GET", `/threads/t-2/runs/${run.json.run_id}`)).toMatchObject({ status: 404, json: { detail: `Run ${run.json.run_id} not found` } });
    // A busy thread: the wait entry holds it; a second run that must reject is a 409 with the fixed busy text only.
    await call("POST", "/threads", { thread_id: "t-busy" });
    const slow = await call("POST", "/threads/t-busy/runs", { assistant_id: "wait", input: { go: true } });
    expect(slow.status).toBe(200);
    const second = await call("POST", "/threads/t-busy/runs", { assistant_id: "wait", input: { go: true }, multitask_strategy: "reject" });
    expect(second.status, second.text).toBe(409);
    expect(Object.keys(second.json)).toEqual(["detail"]);
    expect(second.json.detail).toContain("busy");
    await call("POST", `/threads/t-busy/runs/${slow.json.run_id}/cancel?action=interrupt`);
  });

  it("answers a 422 with a reason that names the parameter and never echoes the bad value", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    await call("POST", "/threads", { thread_id: "t-1" });
    const bad = await call("POST", "/threads/t-1/runs/stream", { assistant_id: "greet", stream_mode: ["synthetic-bad-mode"] });
    expect(bad.status).toBe(422);
    expect(bad.json.detail).toContain("stream_mode");
    expect(bad.text).not.toContain("synthetic-bad-mode");
    const key = await call("POST", "/threads", { "synthetic-bad-key": 1 });
    expect(key.status).toBe(422);
    expect(key.text).not.toContain("synthetic-bad-key");
    expect(key.json.detail).not.toBe("Unprocessable Entity");
    const json = await call("POST", "/threads", undefined, { "x-api-key": TOKEN }, "{not json");
    expect(json).toMatchObject({ status: 422, json: { detail: "Request body is not valid JSON" } });
  });

  it("gives a path id of 300 characters or with a control character the generic text", { timeout: 60_000 }, async () => {
    const { call } = await serve();
    expect(await call("GET", `/threads/${"x".repeat(300)}`)).toMatchObject({ status: 404, json: { detail: "Thread not found" } });
    expect(await call("GET", "/threads/a%0Ab")).toMatchObject({ status: 404, json: { detail: "Thread not found" } });
  });

  it("reads a hidden run exactly like a missing one, and leaves 401 unchanged", { timeout: 120_000 }, async () => {
    const { call } = await serve(`
      export const auth = {
        authenticate: ({ headers }) => { const key = headers['x-api-key']; const id = ({ 'alice-key': 'alice', 'bob-key': 'bob' })[key]; return id ? { kind: 'user', id } : undefined; },
        auth: { '*': request => request.principal.id === 'bob' && request.operationId === 'getRun' ? { allow: false, status: 403, reason: 'bob may not' } : { allow: true } }
      };
    `);
    const alice = { "x-api-key": "alice-key" }, bob = { "x-api-key": "bob-key" };
    await call("POST", "/threads", { thread_id: "own-b" }, bob);
    await call("POST", "/threads", { thread_id: "own-a" }, alice);
    const run = await call("POST", "/threads/own-a/runs", { assistant_id: "greet", input: { name: "A" } }, alice);
    const hidden = await call("GET", `/threads/own-b/runs/${run.json.run_id}`, undefined, bob);
    const missing = await call("GET", "/threads/own-b/runs/00000000-synthetic", undefined, bob);
    expect(hidden.status).toBe(missing.status);
    expect(hidden.text.replace(run.json.run_id, "ID")).toBe(missing.text.replace("00000000-synthetic", "ID"));
    expect(hidden.text).not.toContain("bob may not");
    expect(await call("POST", "/assistants/search", {}, {})).toMatchObject({ status: 401, json: { detail: "Unauthorized" } });
  });
});
