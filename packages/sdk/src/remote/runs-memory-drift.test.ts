// Run memory (get, create, delete) and run drift through the remote client. No server runs: a fake fetch records
// each request, including headers and bodies, and answers it once.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const RUN_ID = "r 1/a?#%";
const RUN_PATH = "/studio/v1/runs/r%201%2Fa%3F%23%25";

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

function recorder(answer: (call: Call) => Response) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const call: Call = {
      url, path: url.startsWith(BASE) ? url.slice(BASE.length) : url, method: init?.method ?? "GET",
      headers: new Headers(init?.headers), body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

// Compilable before the methods exist: missing methods fail at runtime, not at import time.
interface MemoryRecord { readonly id: string; readonly scope: string; readonly content: string; readonly tags: readonly string[]; readonly createdAt: string }
interface MemoryRuns {
  getMemory(runId: string, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
  createMemory(runId: string, body: unknown, options?: { readonly idempotencyKey?: string; readonly signal?: AbortSignal }): Promise<{ readonly record: MemoryRecord }>;
  deleteMemory(runId: string, recordId: string, options?: { readonly idempotencyKey?: string; readonly signal?: AbortSignal }): Promise<{ readonly deleted: true }>;
  drift(runId: string, options?: { readonly signal?: AbortSignal }): Promise<unknown>;
}
const memoryRuns = (client: RemoteAgentClient): MemoryRuns => client.runs as unknown as MemoryRuns;

const RECORD: MemoryRecord = { id: "mem_1", scope: "session", content: "likes tea", tags: ["pref"], createdAt: "2026-11-19T00:00:00.000Z" };
const MEMORY = { available: true, records: [RECORD], writableScopes: ["session", "user"] };
const DRIFT = {
  runId: RUN_ID, entryId: "support", graph: "older", basis: "recorded", ranOn: `sha256:${"a".repeat(64)}`, current: `sha256:${"b".repeat(64)}`,
  changedNodes: ["draft"], removedNodes: [], addedNodes: ["review"], label: null,
  checkpoints: [{ checkpointId: "c1", forkable: "warn", reason: "draft changed", nodes: ["draft"] }]
};

function plain(call: Call): void {
  expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
  expect(call.headers.get("prefer")).toBeNull();
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  expect(call.url).not.toContain(TOKEN);
}

describe("run memory and drift", () => {
  it("getMemory reads the encoded run's memory once, with the caller's signal", async () => {
    const { calls, fetch } = recorder(() => json(200, MEMORY));
    const controller = new AbortController();
    expect(await memoryRuns(connect(BASE, { token: TOKEN, fetch })).getMemory(RUN_ID, { signal: controller.signal })).toEqual(MEMORY);
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["GET", `${BASE}${RUN_PATH}/memory`, undefined]]);
    expect(Object.fromEntries(calls[0]!.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}` });
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    plain(calls[0]!);
  });

  it("getMemory returns an unavailable answer as the server sent it", async () => {
    const answer = { available: false, reason: "This entry keeps no memory here.", entryStore: true };
    const { fetch } = recorder(() => json(200, answer));
    expect(await memoryRuns(connect(BASE, { token: TOKEN, fetch })).getMemory("r_1")).toEqual(answer);
  });

  it("createMemory POSTs content, tags and scope, with an idempotency key when given", async () => {
    const { calls, fetch } = recorder(() => json(201, { record: RECORD }));
    const client = memoryRuns(connect(BASE, { token: TOKEN, fetch }));
    const controller = new AbortController();
    expect(await client.createMemory(RUN_ID, { content: "likes tea", tags: ["pref"], scope: "user" },
      { idempotencyKey: "key-1", signal: controller.signal })).toEqual({ record: RECORD });
    expect(await client.createMemory("r_1", { content: "plain" })).toEqual({ record: RECORD });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", `${RUN_PATH}/memory`, { content: "likes tea", tags: ["pref"], scope: "user" }],
      ["POST", "/studio/v1/runs/r_1/memory", { content: "plain" }]
    ]);
    expect(calls[0]!.headers.get("idempotency-key")).toBe("key-1");
    expect(calls[0]!.headers.get("content-type")).toBe("application/json");
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    expect(calls[1]!.headers.get("idempotency-key")).toBeNull();
    plain(calls[0]!);
  });

  it("deleteMemory sends DELETE with both ids encoded and no body", async () => {
    const { calls, fetch } = recorder(() => json(200, { deleted: true }));
    const client = memoryRuns(connect(BASE, { token: TOKEN, fetch }));
    expect(await client.deleteMemory(RUN_ID, "mem/1 ?", { idempotencyKey: "k" })).toEqual({ deleted: true });
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["DELETE", `${BASE}${RUN_PATH}/memory/mem%2F1%20%3F`, undefined]]);
    expect(calls[0]!.headers.get("idempotency-key")).toBe("k");
    expect(calls[0]!.init?.body).toBeUndefined();
    plain(calls[0]!);
  });

  it("drift reads the encoded run's drift once", async () => {
    const { calls, fetch } = recorder(() => json(200, DRIFT));
    const controller = new AbortController();
    expect(await memoryRuns(connect(BASE, { token: TOKEN, fetch })).drift(RUN_ID, { signal: controller.signal })).toEqual(DRIFT);
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([["GET", `${BASE}${RUN_PATH}/drift`, undefined]]);
    expect(calls[0]!.init?.signal).toBe(controller.signal);
    plain(calls[0]!);
  });

  it("refuses bad arguments with invalid_request before any request", async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const client = memoryRuns(connect(BASE, { token: TOKEN, fetch }));
    const create = (body: unknown, options?: object) => client.createMemory("r_1", body, options as never);
    const attempts: Array<[string, () => Promise<unknown>]> = [
      ["getMemory empty id", () => client.getMemory("")],
      ["getMemory non-string id", () => client.getMemory(1 as never)],
      ["getMemory dot id", () => client.getMemory(".")],
      ["getMemory dotdot id", () => client.getMemory("..")],
      ["getMemory lone surrogate", () => client.getMemory("\ud800")],
      ["drift empty id", () => client.drift("")],
      ["drift dot id", () => client.drift("..")],
      ["getMemory bad signal", () => client.getMemory("r_1", { signal: {} as never })],
      ["create empty id", () => client.createMemory("", { content: "x" })],
      ["create no body", () => create(undefined)],
      ["create array body", () => create([])],
      ["create null body", () => create(null)],
      ["create missing content", () => create({ tags: [] })],
      ["create non-string content", () => create({ content: 1 })],
      ["create blank content", () => create({ content: "  \n" })],
      ["create long content", () => create({ content: "x".repeat(10_001) })],
      ["create unknown key", () => create({ content: "x", extra: 1 })],
      ["create tags not array", () => create({ content: "x", tags: "a" })],
      ["create too many tags", () => create({ content: "x", tags: Array.from({ length: 21 }, () => "t") })],
      ["create long tag", () => create({ content: "x", tags: ["t".repeat(65)] })],
      ["create non-string tag", () => create({ content: "x", tags: [1] })],
      ["create tags with a hole", () => create({ content: "x", tags: [, "a"] })],
      ["create bad scope", () => create({ content: "x", scope: "global" })],
      ["create non-string key", () => create({ content: "x" }, { idempotencyKey: 1 })],
      ["delete empty record", () => client.deleteMemory("r_1", "")],
      ["delete dot record", () => client.deleteMemory("r_1", "..")],
      ["delete empty run", () => client.deleteMemory("", "m")],
      ["delete non-string key", () => client.deleteMemory("r_1", "m", { idempotencyKey: 1 as never })],
      ["delete bad options", () => client.deleteMemory("r_1", "m", "key" as never)]
    ];
    for (const [label, attempt] of attempts) {
      const error = await refusal(attempt());
      expect(error.code, label).toBe("invalid_request");
    }
    expect(calls).toHaveLength(0);
  });

  it("reads each own option once and ignores inherited ones", async () => {
    const { calls, fetch } = recorder(() => json(200, { record: RECORD }));
    const client = memoryRuns(connect(BASE, { token: TOKEN, fetch }));
    let reads = 0;
    const options = { get idempotencyKey() { reads += 1; return "once"; } };
    await client.createMemory("r_1", { content: "x" }, options);
    expect(reads).toBe(1);
    const inherited = Object.create({ idempotencyKey: "inherited", signal: new AbortController().signal }) as object;
    await client.createMemory("r_1", { content: "x" }, inherited);
    expect(calls[1]!.headers.get("idempotency-key")).toBeNull();
    expect(calls[1]!.init?.signal).toBeUndefined();
    const inheritedContent = Object.create({ content: "inherited" }) as object;
    expect((await refusal(client.createMemory("r_1", inheritedContent))).code).toBe("invalid_request");
  });

  it("does not retry and preserves a server refusal", async () => {
    const { calls, fetch } = recorder(() => json(409, { error: { code: "memory_unavailable", message: "This entry does not expose its memory store here." } }));
    const client = memoryRuns(connect(BASE, { token: TOKEN, fetch }));
    const error = await refusal(client.createMemory("r_1", { content: "x" }));
    expect([error.status, error.code]).toEqual([409, "memory_unavailable"]);
    expect(calls).toHaveLength(1);
    const missing = recorder(() => json(404, { error: { code: "not_found", message: "No run has this id." } }));
    const gone = await refusal(memoryRuns(connect(BASE, { token: TOKEN, fetch: missing.fetch })).deleteMemory("r_1", "m"));
    expect([gone.status, gone.code]).toEqual([404, "not_found"]);
    expect(missing.calls).toHaveLength(1);
  });
});
