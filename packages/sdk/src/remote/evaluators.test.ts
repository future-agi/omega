import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const BODY = { name: "quality", judge: {}, description: "A saved judge" };
const VERSION = { ...BODY, version: 2, createdAt: "2026-11-16T00:00:00.000Z", extra: "kept" };
const PAGE = { evaluators: [VERSION], total: 3 };
const DELETED = { protocol: 1, evaluator: "quality", versions: 2 };

// Structural test surface keeps these contracts compilable before the resource exists.
interface Evaluators {
  list(query?: Record<string, unknown>, options?: { signal?: AbortSignal | undefined }): Promise<unknown>;
  get(name: unknown, options?: { signal?: AbortSignal | undefined }): Promise<unknown>;
  getVersion(name: unknown, version: unknown, options?: { signal?: AbortSignal | undefined }): Promise<unknown>;
  create(body: unknown, options?: { signal?: AbortSignal | undefined }): Promise<unknown>;
  delete(name: unknown, options?: { signal?: AbortSignal | undefined }): Promise<unknown>;
}
function recorder(value: unknown = VERSION, status = 200) {
  const calls: { url: string; method: string; headers: Headers; body: unknown; init?: RequestInit }[] = [];
  const client = connect(BASE, { token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
      ...(init === undefined ? {} : { init }) });
    return new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });
  } });
  return { calls, evaluators: (client as unknown as { evaluators: Evaluators }).evaluators };
}

const operations: Array<[string, (resource: Evaluators, signal?: AbortSignal) => Promise<unknown>, string, string, unknown]> = [
  ["list", (r, signal) => r.list({ limit: 0, offset: 4 }, { signal }), "GET", "?limit=0&offset=4", undefined],
  ["get", (r, signal) => r.get("quality /?#é", { signal }), "GET", "/quality%20%2F%3F%23%C3%A9", undefined],
  ["getVersion", (r, signal) => r.getVersion("quality /?#é", 2, { signal }), "GET", "/quality%20%2F%3F%23%C3%A9/versions/2", undefined],
  ["create", (r, signal) => r.create(BODY, { signal }), "POST", "", BODY],
  ["delete", (r, signal) => r.delete("quality /?#é", { signal }), "DELETE", "/quality%20%2F%3F%23%C3%A9", undefined]
];

describe("evaluator registry", () => {
  it.each(operations)("%s sends one exact request and returns the complete JSON", async (name, operation, method, suffix, body) => {
    const answer = name === "list" ? PAGE : name === "delete" ? DELETED : VERSION;
    const { calls, evaluators } = recorder(answer, name === "create" ? 201 : 200);
    const signal = new AbortController().signal;
    expect(await operation(evaluators, signal)).toEqual(answer);
    expect(calls).toHaveLength(1);
    const call = calls[0]!;
    expect([call.url, call.method, call.body]).toEqual([`${BASE}/studio/v1/evaluators${suffix}`, method, body]);
    expect(Object.fromEntries(call.headers)).toEqual({ accept: "application/json", authorization: `Bearer ${TOKEN}`,
      ...(body === undefined ? {} : { "content-type": "application/json" }) });
    expect(call.init?.signal).toBe(signal);
    expect(call.init?.credentials).toBe("omit");
    expect(call.init?.redirect).toBe("manual");
  });

  it("list sends only own limit and offset, leaving defaults to the server", async () => {
    const { calls, evaluators } = recorder(PAGE);
    await evaluators.list();
    await evaluators.list({ limit: 2, offset: 0, name: "ignored", sort: "ignored" });
    await evaluators.list(Object.create({ limit: 9, offset: 8 }) as Record<string, unknown>);
    expect(calls.map((call) => call.url)).toEqual([
      `${BASE}/studio/v1/evaluators`, `${BASE}/studio/v1/evaluators?limit=2&offset=0`, `${BASE}/studio/v1/evaluators`
    ]);
  });

  it("create also returns an unchanged version from a 200 without rewriting the body", async () => {
    const { calls, evaluators } = recorder(VERSION);
    const body = Object.freeze({ ...BODY, judge: Object.freeze({}) });
    expect(await evaluators.create(body)).toEqual(VERSION);
    expect(calls[0]!.body).toEqual(body);
  });

  it("refuses invalid names in every operation before dispatch", async () => {
    const { calls, evaluators } = recorder();
    for (const name of [undefined, null, "", 1, true, [], {}]) {
      for (const run of [() => evaluators.get(name), () => evaluators.getVersion(name, 1),
        () => evaluators.delete(name), () => evaluators.create({ ...BODY, name })]) {
        await expect(Promise.resolve().then(run)).rejects.toMatchObject({ status: null, code: "invalid_request" });
      }
    }
    await expect(Promise.resolve().then(() => evaluators.create(Object.create(BODY)))).rejects.toMatchObject({ code: "invalid_request" });
    expect(calls).toHaveLength(0);
  });

  it("refuses versions outside the route's positive safe integers before dispatch", async () => {
    const { calls, evaluators } = recorder();
    for (const version of [undefined, null, 0, -1, 1.5, "1", true, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
      await expect(Promise.resolve().then(() => evaluators.getVersion("quality", version))).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toHaveLength(0);
    await evaluators.getVersion("quality", Number.MAX_SAFE_INTEGER);
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/evaluators/quality/versions/9007199254740991`);
  });

  it("refuses non-object create bodies before dispatch", async () => {
    const { calls, evaluators } = recorder();
    for (const body of [undefined, null, "quality", 1, true, [], () => ({})]) {
      await expect(Promise.resolve().then(() => evaluators.create(body))).rejects.toMatchObject({ status: null, code: "invalid_request" });
    }
    expect(calls).toHaveLength(0);
  });

  it.each(operations)("%s preserves refusal status and code, never retrying", async (_name, operation) => {
    for (const [status, code] of [[400, "invalid_evaluator"], [404, "evaluator_not_found"], [404, "version_not_found"],
      [413, "payload_too_large"], [503, "unavailable"]] as const) {
      const { calls, evaluators } = recorder({ error: { code, message: "Server refusal", details: { path: "$.judge" } } }, status);
      const error: unknown = await operation(evaluators).catch((reason: unknown) => reason);
      expect(error).toBeInstanceOf(RemoteAgentError);
      expect(error).toMatchObject({ status, code, details: { path: "$.judge" } });
      expect(calls).toHaveLength(1);
    }
  });
});
