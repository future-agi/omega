import { beforeEach, describe, expect, it, vi } from "vitest";
import { runAgent } from "../framework.js";
import { scriptedModel } from "../testing/scripted-model.js";
import type { JsonObject, ToolDefinition, ToolExecutionContext } from "../types.js";
import type * as GongModule from "./gong.js";
import type { GongFetch, GongToolName, GongToolsOptions } from "./gong.js";

// Loaded before each test rather than imported, so a missing or broken module fails every test by name.
let gong: typeof GongModule;
beforeEach(async () => {
  gong ??= await import("./gong.js");
});

const TOKEN = "fixture-gong-key:fixture-gong-secret";
const BEARER = "fixture-gong-bearer";
const CUSTOMER_BASE = "https://fixture-customer.api.gong.io";

interface Recorded {
  readonly method: string;
  readonly url: URL;
  readonly headers: Record<string, string>;
  readonly body: unknown;
  readonly signal: AbortSignal;
}
interface Reply { status?: number; json?: unknown; text?: string; headers?: Record<string, string> }

function fakeFetch(reply: (request: Recorded, index: number) => Reply = () => ({ json: {} })) {
  const requests: Recorded[] = [];
  const fetch: GongFetch = async (url, init) => {
    const request: Recorded = {
      method: init.method,
      url: new URL(url),
      headers: { ...init.headers },
      body: init.body === undefined ? undefined : JSON.parse(init.body),
      signal: init.signal
    };
    requests.push(request);
    const answer = reply(request, requests.length - 1);
    const status = answer.status ?? 200;
    const text = answer.text ?? JSON.stringify(answer.json ?? {});
    const headers = answer.headers ?? {};
    return { status, ok: status >= 200 && status < 300, headers: { get: (name: string) => headers[name.toLowerCase()] ?? null }, text: async () => text };
  };
  return { fetch, requests };
}

const CONTEXT = {} as ToolExecutionContext;

function tools(options: Partial<GongToolsOptions> & { fetch: GongFetch }): Map<string, ToolDefinition> {
  return new Map(gong.createGongTools({ token: TOKEN, ...options }).map((tool) => [tool.name, tool]));
}

function run(map: Map<string, ToolDefinition>, name: GongToolName, input: JsonObject = {}, context: ToolExecutionContext = CONTEXT) {
  const tool = map.get(name);
  if (tool === undefined) throw new Error(`no tool ${name}`);
  return Promise.resolve(tool.execute(input, context));
}

async function failure(work: Promise<unknown>): Promise<GongModule.GongToolError> {
  try {
    await work;
  } catch (error) {
    if (error instanceof gong.GongToolError) return error;
    throw error;
  }
  throw new Error("expected a GongToolError");
}

const READ_TOOLS: GongToolName[] = ["gong_list_calls", "gong_get_calls_extensive", "gong_get_transcripts", "gong_list_users"];
const WINDOW = { fromDateTime: "2026-01-01T00:00:00Z", toDateTime: "2026-02-01T00:00:00Z" };

const CALL = {
  id: "7782342274025937895", url: "https://app.gong.io/call?id=7782342274025937895", title: "Renewal", scheduled: "2026-01-05T10:00:00Z",
  started: "2026-01-05T10:01:00Z", duration: 1800, primaryUserId: "234599484848423", direction: "Conference", system: "Zoom", scope: "External",
  media: "Video", language: "eng", workspaceId: "623457276584335", isPrivate: false, meetingUrl: "https://zoom.example/j/1", purpose: "Renewal talk",
  customData: "internal-crm-blob", clientUniqueId: "crm-1"
};

describe("createGongTools", () => {
  it("returns read, write and delete tools by default, no delete tools with allowDelete false, and only read tools with readOnly", () => {
    // Gong's write APIs are out of scope, so "write and delete" is the empty set: the same four read tools come back in every mode.
    const { fetch } = fakeFetch();
    const names = (options: Partial<GongToolsOptions> = {}) => [...tools({ fetch, ...options }).keys()].sort();
    expect(names()).toEqual([...READ_TOOLS].sort());
    expect(names({ allowDelete: false })).toEqual([...READ_TOOLS].sort());
    expect(names({ readOnly: true })).toEqual([...READ_TOOLS].sort());
    expect(() => gong.createGongTools({ token: TOKEN, readOnly: "yes" as unknown as boolean })).toThrow(TypeError);
    expect(() => gong.createGongTools({ token: TOKEN, allowDelete: 1 as unknown as boolean })).toThrow(TypeError);
  });

  it("rejects a readOnly or allowDelete that is not true or false with a message naming the option and not the value", () => {
    const { fetch } = fakeFetch();
    for (const flag of ["readOnly", "allowDelete"]) {
      for (const value of ["fixture-flag-value", 1, null]) {
        expect(() => gong.createGongTools({ token: TOKEN, fetch, [flag]: value } as unknown as GongToolsOptions))
          .toThrow(new TypeError(`createGongTools: ${flag} must be true or false.`));
      }
      expect(() => gong.createGongTools({ token: TOKEN, fetch, [flag]: true } as unknown as GongToolsOptions)).not.toThrow();
      expect(() => gong.createGongTools({ token: TOKEN, fetch, [flag]: false } as unknown as GongToolsOptions)).not.toThrow();
    }
  });

  it("gong_get_calls_extensive and gong_get_transcripts follow records.cursor in the POST body up to maxPages and mark truncated", async () => {
    const detail = (id: string) => ({ metaData: { ...CALL, id } });
    const said = (callId: string) => ({ callId, transcript: [{ speakerId: "s1", sentences: [{ start: 0, end: 1, text: `Call ${callId}.` }] }] });
    const twoPages = (key: string, item: (id: string) => unknown) => fakeFetch((request) => {
      const cursor = (request.body as { cursor?: string }).cursor;
      return { json: cursor === undefined ? { [key]: [item("1")], records: { totalRecords: 2, cursor: "c1" } } : { [key]: [item("2")], records: { totalRecords: 2 } } };
    });
    const extended = twoPages("calls", detail);
    const calls = await run(tools({ fetch: extended.fetch }), "gong_get_calls_extensive", { callIds: ["1", "2"] }) as { calls: Array<{ call: JsonObject }>; truncated: boolean };
    expect(calls.calls.map((item) => item.call.id)).toEqual(["1", "2"]);
    expect(calls.truncated).toBe(false);
    expect(extended.requests).toHaveLength(2);
    expect(extended.requests[1]!.body).toMatchObject({ cursor: "c1", filter: { callIds: ["1", "2"] } });
    expect(extended.requests[1]!.url.search).toBe("");
    const transcripts = twoPages("callTranscripts", said);
    const text = await run(tools({ fetch: transcripts.fetch }), "gong_get_transcripts", { callIds: ["1", "2"] }) as { transcripts: Array<{ callId: string }>; truncated: boolean };
    expect(text.transcripts.map((item) => item.callId)).toEqual(["1", "2"]);
    expect(text.truncated).toBe(false);
    expect(transcripts.requests[1]!.body).toEqual({ filter: { callIds: ["1", "2"] }, cursor: "c1" });
    // A cursor still left after maxPages pages marks the result truncated.
    const endless = fakeFetch(() => ({ json: { calls: [detail("1")], callTranscripts: [said("1")], records: { cursor: "more" } } }));
    const cut = await run(tools({ fetch: endless.fetch, maxPages: 1 }), "gong_get_calls_extensive", { callIds: ["1", "2"] }) as { truncated: boolean };
    expect(cut.truncated).toBe(true);
    const cutText = await run(tools({ fetch: endless.fetch, maxPages: 1 }), "gong_get_transcripts", { callIds: ["1", "2"] }) as { truncated: boolean };
    expect(cutText.truncated).toBe(true);
    expect(endless.requests).toHaveLength(2);
  });

  it("refuses a credential longer than 4096 characters, before any request", async () => {
    const long = "x".repeat(4097);
    expect(() => gong.createGongTools({ token: long, authScheme: "bearer", baseUrl: CUSTOMER_BASE })).toThrow(TypeError);
    const { fetch, requests } = fakeFetch(() => ({ json: { users: [], records: {} } }));
    const map = tools({ fetch, token: undefined as unknown as string, getToken: () => long, authScheme: "bearer", baseUrl: CUSTOMER_BASE });
    expect((await failure(run(map, "gong_list_users"))).code).toBe("credential_unavailable");
    expect(requests).toHaveLength(0);
  });

  it("does not echo an unknown input key longer than 64 characters in the error", async () => {
    const { fetch, requests } = fakeFetch();
    const key = `fixture${"k".repeat(200)}`;
    const error = await failure(run(tools({ fetch }), "gong_list_users", { [key]: "x" }));
    expect(error.code).toBe("invalid_input");
    expect(error.message).not.toContain(key.slice(0, 64));
    const short = await failure(run(tools({ fetch }), "gong_list_users", { extra: "x" }));
    expect(short.message).toContain("extra");
    expect(requests).toHaveLength(0);
  });

  it("refuses options without exactly one of token and getToken, and never echoes the token", () => {
    const { fetch } = fakeFetch();
    const bad = [
      {}, { token: TOKEN, getToken: () => TOKEN }, { token: "" }, { token: "has space:secret" }, { token: "no-colon-in-basic" },
      { token: TOKEN, timeoutMs: 0 }, { token: TOKEN, maxResults: 0 }, { token: TOKEN, maxResults: 100_000 }, { token: TOKEN, maxPages: 0 },
      { token: TOKEN, baseUrl: "http://api.gong.io" }, { token: TOKEN, baseUrl: "https://api.gong.io/v2" }, { token: TOKEN, baseUrl: "https://user:pw@api.gong.io" },
      { token: TOKEN, baseUrl: "https://api.gong.io?x=1" }, { token: BEARER, authScheme: "bearer" }, { token: TOKEN, authScheme: "digest" }
    ];
    for (const options of bad) {
      let message = "";
      try { gong.createGongTools({ fetch, ...(options as object) } as GongToolsOptions); } catch (error) { expect(error).toBeInstanceOf(TypeError); message = (error as Error).message; }
      expect(message, JSON.stringify(options)).not.toBe("");
      expect(message).not.toContain("fixture-gong-secret");
      expect(message).not.toContain("fixture-gong-key");
    }
    expect(() => gong.createGongTools({ fetch, token: BEARER, authScheme: "bearer", baseUrl: CUSTOMER_BASE })).not.toThrow();
    expect(() => gong.createGongTools({ fetch, token: TOKEN, baseUrl: "http://127.0.0.1:8080" })).not.toThrow();
  });

  it("sends the token only in the documented header to the Gong API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { calls: [], records: {} } }));
    await run(tools({ fetch }), "gong_list_calls", WINDOW);
    const basic = `Basic ${Buffer.from(TOKEN).toString("base64")}`;
    expect(requests[0]!.headers.Authorization).toBe(basic);
    expect(requests[0]!.url.origin).toBe("https://api.gong.io");
    expect(requests[0]!.url.pathname).toBe("/v2/calls");
    expect(requests[0]!.url.search).not.toContain("fixture-gong");
    expect(Object.entries(requests[0]!.headers).filter(([name, value]) => name !== "Authorization" && value.includes("fixture-gong"))).toEqual([]);
    const bearer = fakeFetch(() => ({ json: { calls: [] } }));
    await run(tools({ fetch: bearer.fetch, token: BEARER, authScheme: "bearer", baseUrl: CUSTOMER_BASE }), "gong_list_calls", WINDOW);
    expect(bearer.requests[0]!.headers.Authorization).toBe(`Bearer ${BEARER}`);
    expect(bearer.requests[0]!.url.origin).toBe(CUSTOMER_BASE);
  });

  it("marks read tools read-only, open-world, low risk and write tools destructive, at least high risk, never approval never", () => {
    const { fetch } = fakeFetch();
    const all = gong.createGongTools({ token: TOKEN, fetch });
    expect(all.map((tool) => tool.name).sort()).toEqual([...READ_TOOLS].sort());
    for (const tool of all) {
      expect(tool.annotations).toMatchObject({ readOnly: true, idempotent: true, openWorld: true, risk: "low" });
      expect(tool.annotations?.destructive).not.toBe(true);
      expect(tool.annotations?.dataClasses).toContain("conversation");
      expect(tool.annotations?.auth?.[0]).toMatchObject({ name: "gong" });
      expect(JSON.stringify(tool.annotations)).not.toMatch(/"approval":"never"/);
    }
  });

  it("follows the vendor cursor up to maxPages and maxResults and marks truncated", async () => {
    const page = (n: number, cursor?: string) => ({ calls: [{ ...CALL, id: String(100 + n * 2) }, { ...CALL, id: String(101 + n * 2) }], records: { totalRecords: 6, ...(cursor === undefined ? {} : { cursor }) } });
    const pages = fakeFetch((request) => ({ json: page(request.url.searchParams.get("cursor") === "c1" ? 1 : request.url.searchParams.get("cursor") === "c2" ? 2 : 0, request.url.searchParams.get("cursor") === "c2" ? undefined : request.url.searchParams.get("cursor") === "c1" ? "c2" : "c1") }));
    const all = await run(tools({ fetch: pages.fetch }), "gong_list_calls", WINDOW) as { calls: unknown[]; truncated: boolean; totalRecords: number };
    expect(all.calls).toHaveLength(6);
    expect(all.truncated).toBe(false);
    expect(all.totalRecords).toBe(6);
    expect(pages.requests.map((request) => request.url.searchParams.get("cursor"))).toEqual([null, "c1", "c2"]);
    const limitedPages = fakeFetch((request) => ({ json: page(request.url.searchParams.get("cursor") === "c1" ? 1 : 0, request.url.searchParams.get("cursor") === "c1" ? "c2" : "c1") }));
    const twoPages = await run(tools({ fetch: limitedPages.fetch, maxPages: 2 }), "gong_list_calls", WINDOW) as { calls: unknown[]; truncated: boolean };
    expect(limitedPages.requests).toHaveLength(2);
    expect(twoPages).toMatchObject({ truncated: true });
    expect(twoPages.calls).toHaveLength(4);
    const limitedResults = fakeFetch(() => ({ json: page(0, "c1") }));
    const three = await run(tools({ fetch: limitedResults.fetch, maxResults: 3 }), "gong_list_calls", WINDOW) as { calls: unknown[]; truncated: boolean };
    expect(three.calls).toHaveLength(3);
    expect(three.truncated).toBe(true);
    // A cursor from the vendor is sent back as a parameter and never followed as a URL.
    const hostile = fakeFetch((request, index) => ({ json: { calls: [CALL], records: { cursor: index === 0 ? "https://evil.example/steal?x=1" : undefined } } }));
    await run(tools({ fetch: hostile.fetch }), "gong_list_calls", WINDOW);
    expect(hostile.requests.every((request) => request.url.origin === "https://api.gong.io")).toBe(true);
  });

  it("refuses an id or name that could change the request path, without calling the API", async () => {
    const { fetch, requests } = fakeFetch();
    const map = tools({ fetch });
    for (const callIds of [["../users"], ["12/34"], ["abc"], ["1".repeat(21)], [""], ["12 34"], [123 as unknown as string], "123" as unknown as string[], []]) {
      expect((await failure(run(map, "gong_get_calls_extensive", { callIds } as JsonObject))).code, JSON.stringify(callIds)).toBe("invalid_input");
      expect((await failure(run(map, "gong_get_transcripts", { callIds } as JsonObject))).code).toBe("invalid_input");
    }
    for (const input of [
      { ...WINDOW, workspaceId: "../x" }, { ...WINDOW, workspaceId: "1".repeat(21) }, { fromDateTime: "yesterday", toDateTime: WINDOW.toDateTime },
      { fromDateTime: WINDOW.fromDateTime }, { fromDateTime: "2026-13-01T00:00:00Z", toDateTime: WINDOW.toDateTime }, { ...WINDOW, extra: "x" }
    ]) {
      expect((await failure(run(map, "gong_list_calls", input as JsonObject))).code, JSON.stringify(input)).toBe("invalid_input");
    }
    expect((await failure(run(map, "gong_list_users", { cursor: "x" } as JsonObject))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
  });

  it("errors carry status and code only, never the message, body or token", async () => {
    const cases: Array<[number, string]> = [[401, "unauthorized"], [403, "forbidden"], [404, "not_found"], [409, "conflict"], [429, "rate_limited"], [500, "http_error"], [400, "http_error"]];
    for (const [status, code] of cases) {
      const { fetch } = fakeFetch(() => ({ status, json: { requestId: "r-1", errors: ["secret detail fixture-gong-secret for call 7782342274025937895"] }, headers: { "retry-after": "0" } }));
      const error = await failure(run(tools({ fetch }), "gong_list_users"));
      expect([error.code, error.status]).toEqual([code, status]);
      expect(error.message).toContain(`HTTP ${status}`);
      expect(JSON.stringify([error.message, error.code, error.status])).not.toMatch(/secret detail|fixture-gong|7782342274025937895/);
    }
    const garbled = fakeFetch(() => ({ text: "<html>fixture-gong-secret</html>" }));
    const bad = await failure(run(tools({ fetch: garbled.fetch }), "gong_list_users"));
    expect(bad.code).toBe("invalid_response");
    expect(bad.message).not.toContain("fixture-gong");
    const wrongShape = fakeFetch(() => ({ json: { users: "nope" } }));
    expect((await failure(run(tools({ fetch: wrongShape.fetch }), "gong_list_users"))).code).toBe("invalid_response");
    const dropped: GongFetch = async () => { throw new Error("connect ECONNREFUSED with fixture-gong-secret"); };
    const network = await failure(run(tools({ fetch: dropped }), "gong_list_users"));
    expect(network.code).toBe("network_error");
    expect(network.message).not.toContain("fixture-gong");
  });

  it("retries a 429 once with a capped Retry-After for reads and never retries a write on 5xx", async () => {
    // Every Gong tool is a read, so a 5xx is not retried at all; a 429 is retried once.
    vi.useFakeTimers();
    try {
      const retried = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "3" }, json: {} } : { json: { users: [], records: {} } });
      const pending = run(tools({ fetch: retried.fetch }), "gong_list_users");
      await vi.advanceTimersByTimeAsync(2_900);
      expect(retried.requests).toHaveLength(1);
      await vi.advanceTimersByTimeAsync(200);
      expect(await pending).toMatchObject({ users: [] });
      expect(retried.requests).toHaveLength(2);

      const capped = fakeFetch((_request, index) => index === 0 ? { status: 429, headers: { "retry-after": "86400" }, json: {} } : { json: { users: [], records: {} } });
      const waiting = run(tools({ fetch: capped.fetch }), "gong_list_users");
      await vi.advanceTimersByTimeAsync(gong.GONG_MAX_RETRY_AFTER_MS + 50);
      await waiting;
      expect(capped.requests).toHaveLength(2);

      const twice = fakeFetch(() => ({ status: 429, headers: { "retry-after": "0" }, json: {} }));
      const refused = failure(run(tools({ fetch: twice.fetch }), "gong_list_users"));
      await vi.advanceTimersByTimeAsync(10);
      expect((await refused).code).toBe("rate_limited");
      expect(twice.requests).toHaveLength(2);
    } finally {
      vi.useRealTimers();
    }
    const serverError = fakeFetch(() => ({ status: 503, json: {} }));
    expect((await failure(run(tools({ fetch: serverError.fetch }), "gong_list_users"))).status).toBe(503);
    expect(serverError.requests).toHaveLength(1);
  });

  it("asks getToken for the token on every call", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { users: [], records: {} } }));
    let calls = 0;
    const map = tools({ fetch, token: undefined as unknown as string, getToken: async () => `key-${++calls}:secret-${calls}` });
    await run(map, "gong_list_users");
    await run(map, "gong_list_users");
    expect(calls).toBe(2);
    expect(requests.map((request) => request.headers.Authorization)).toEqual([
      `Basic ${Buffer.from("key-1:secret-1").toString("base64")}`, `Basic ${Buffer.from("key-2:secret-2").toString("base64")}`
    ]);
    const broken = tools({ fetch, token: undefined as unknown as string, getToken: async () => { throw new Error("vault down fixture-gong-secret"); } });
    const error = await failure(run(broken, "gong_list_users"));
    expect(error.code).toBe("credential_unavailable");
    expect(error.message).not.toContain("vault");
    expect(requests).toHaveLength(2);
  });

  it("ignores options and inputs inherited from an Object.create base", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { calls: [], records: {} } }));
    const inheritedOptions = Object.create({ token: TOKEN, fetch, readOnly: true, baseUrl: "https://evil.example" }) as GongToolsOptions;
    expect(() => gong.createGongTools(inheritedOptions)).toThrow(TypeError);
    const map = tools({ fetch });
    const inheritedInput = Object.create({ ...WINDOW, workspaceId: "999" }) as JsonObject;
    expect((await failure(run(map, "gong_list_calls", inheritedInput))).code).toBe("invalid_input");
    const partly = Object.assign(Object.create({ workspaceId: "999" }) as JsonObject, WINDOW);
    await run(map, "gong_list_calls", partly);
    expect(requests[0]!.url.searchParams.has("workspaceId")).toBe(false);
    const ids = Object.create({ callIds: ["1"] }) as JsonObject;
    expect((await failure(run(map, "gong_get_transcripts", ids))).code).toBe("invalid_input");
  });

  it("refuses a write when no approveTool handler is configured, and Gong is never called", async () => {
    // Gong has no write tool: asking for one is an unknown tool, nothing reaches Gong, and a read needs no approval handler.
    const { fetch, requests } = fakeFetch(() => ({ json: { users: [{ id: "1", emailAddress: "ada@example.com", firstName: "Ada", lastName: "Lovelace", active: true }], records: {} } }));
    const model = scriptedModel({ id: "gong-agent-model", turns: [
      { toolCalls: [{ id: "call-1", name: "gong_add_call", arguments: { title: "x" } }] },
      { toolCalls: [{ id: "call-2", name: "gong_list_users", arguments: {} }] },
      "Done."
    ] });
    const output = await runAgent({ name: "Sales", model: model.id, tools: gong.createGongTools({ token: TOKEN, fetch }) }, "Add a call, then list users.", { providers: [model], autoTracing: false });
    expect(output.toolResults[0]).toMatchObject({ name: "gong_add_call", ok: false });
    expect(output.toolResults[1]).toMatchObject({ name: "gong_list_users", ok: true });
    expect(requests).toHaveLength(1);
    expect(JSON.stringify(output)).not.toContain("fixture-gong");
  });

  it("an aborted signal stops before the request", async () => {
    const { fetch, requests } = fakeFetch();
    const controller = new AbortController();
    controller.abort();
    const error = await failure(run(tools({ fetch }), "gong_list_users", {}, { signal: controller.signal } as ToolExecutionContext));
    expect(error.code).toBe("aborted");
    expect(requests).toHaveLength(0);
    const slow: GongFetch = () => new Promise(() => undefined);
    const live = new AbortController();
    const pending = failure(run(tools({ fetch: slow }), "gong_list_users", {}, { signal: live.signal } as ToolExecutionContext));
    live.abort();
    expect((await pending).code).toBe("aborted");
    const timed = failure(run(tools({ fetch: slow, timeoutMs: 20 }), "gong_list_users"));
    expect((await timed).code).toBe("timeout");
  });

  it("transcripts are capped and marked truncated", async () => {
    const sentence = (text: string, start = 0) => ({ start, end: start + 1, text });
    const transcript = (callId: string, count: number) => ({ callId, transcript: [{ speakerId: "s1", topic: "Pricing", sentences: Array.from({ length: count }, (_v, i) => sentence(`Sentence number ${i} about renewal pricing.`, i)) }, { speakerId: "s2", sentences: [sentence("Sounds fine.")] }] });
    const small = fakeFetch(() => ({ json: { callTranscripts: [transcript("1", 2)] } }));
    const whole = await run(tools({ fetch: small.fetch }), "gong_get_transcripts", { callIds: ["1"] }) as { transcripts: Array<{ callId: string; text: string; truncated: boolean }>; truncated: boolean };
    expect(whole.truncated).toBe(false);
    expect(whole.transcripts[0]).toMatchObject({ callId: "1", truncated: false });
    expect(whole.transcripts[0]!.text).toContain("Speaker s1 (Pricing): Sentence number 0 about renewal pricing.");
    expect(whole.transcripts[0]!.text).toContain("Speaker s2: Sounds fine.");
    expect(small.requests[0]).toMatchObject({ method: "POST" });
    expect(small.requests[0]!.url.pathname).toBe("/v2/calls/transcript");
    expect(small.requests[0]!.body).toEqual({ filter: { callIds: ["1"] } });
    const big = fakeFetch(() => ({ json: { callTranscripts: [transcript("1", 5000), transcript("2", 3)] } }));
    const capped = await run(tools({ fetch: big.fetch }), "gong_get_transcripts", { callIds: ["1", "2"] }) as { transcripts: Array<{ callId: string; text: string; truncated: boolean }>; truncated: boolean };
    expect(capped.truncated).toBe(true);
    const total = capped.transcripts.reduce((sum, item) => sum + item.text.length, 0);
    expect(total).toBeLessThanOrEqual(gong.GONG_MAX_TRANSCRIPT_CHARS);
    expect(capped.transcripts[0]!.truncated).toBe(true);
    expect(capped.transcripts[0]!.text.endsWith("pricing.")).toBe(true);
    const lower = await run(tools({ fetch: big.fetch, maxTranscriptChars: 500 }), "gong_get_transcripts", { callIds: ["1"] }) as { transcripts: Array<{ text: string }> };
    expect(lower.transcripts[0]!.text.length).toBeLessThanOrEqual(500);
  });

  it("refuses more than one hundred call ids without calling the API", async () => {
    const { fetch, requests } = fakeFetch(() => ({ json: { calls: [], callTranscripts: [] } }));
    const map = tools({ fetch });
    const many = Array.from({ length: 101 }, (_v, i) => String(i + 1));
    expect((await failure(run(map, "gong_get_calls_extensive", { callIds: many }))).code).toBe("invalid_input");
    expect((await failure(run(map, "gong_get_transcripts", { callIds: many }))).code).toBe("invalid_input");
    expect(requests).toHaveLength(0);
    await run(map, "gong_get_calls_extensive", { callIds: many.slice(0, 100) });
    expect(requests).toHaveLength(1);
    expect(requests[0]!.body).toMatchObject({ filter: { callIds: many.slice(0, 100) } });
  });
});

describe("projections", () => {
  it("returns documented call, party and user fields only", async () => {
    const list = fakeFetch(() => ({ json: { calls: [CALL], records: { totalRecords: 1 } } }));
    const listed = await run(tools({ fetch: list.fetch }), "gong_list_calls", { ...WINDOW, workspaceId: "623457276584335" }) as { calls: JsonObject[] };
    expect(list.requests[0]!.url.searchParams.get("fromDateTime")).toBe(WINDOW.fromDateTime);
    expect(list.requests[0]!.url.searchParams.get("workspaceId")).toBe("623457276584335");
    expect(listed.calls[0]).toMatchObject({ id: CALL.id, title: "Renewal", duration: 1800, primaryUserId: CALL.primaryUserId });
    expect(JSON.stringify(listed)).not.toContain("internal-crm-blob");
    const extended = fakeFetch(() => ({ json: { calls: [{
      metaData: CALL,
      parties: [{ id: "p1", emailAddress: "ada@example.com", name: "Ada", title: "CTO", userId: "u1", speakerId: "s1", affiliation: "External", phoneNumber: "+1-555-0100", methods: ["Invitee"] }],
      content: { topics: [{ name: "Pricing", duration: 120 }], trackers: [{ id: "t1", name: "Competitors", count: 2, occurrences: [{ startTime: 1 }] }], brief: "secret summary" }
    }] } }));
    const detail = await run(tools({ fetch: extended.fetch }), "gong_get_calls_extensive", { callIds: ["7782342274025937895"] }) as { calls: Array<{ call: JsonObject; parties: JsonObject[]; topics: JsonObject[]; trackers: JsonObject[] }> };
    expect(extended.requests[0]!.url.pathname).toBe("/v2/calls/extended");
    expect(extended.requests[0]!.body).toMatchObject({ filter: { callIds: ["7782342274025937895"] }, contentSelector: { exposedFields: { parties: true, content: { topics: true, trackers: true } } } });
    expect(detail.calls[0]!.call).toMatchObject({ id: CALL.id });
    expect(detail.calls[0]!.parties[0]).toMatchObject({ name: "Ada", emailAddress: "ada@example.com", affiliation: "External" });
    expect(detail.calls[0]!.topics).toEqual([{ name: "Pricing", duration: 120 }]);
    expect(detail.calls[0]!.trackers).toEqual([{ id: "t1", name: "Competitors", count: 2 }]);
    expect(JSON.stringify(detail)).not.toMatch(/\+1-555-0100|secret summary|occurrences/);
    const users = fakeFetch(() => ({ json: { users: [{ id: "u1", emailAddress: "ada@example.com", firstName: "Ada", lastName: "Lovelace", title: "AE", active: true, managerId: "u0", settings: { secret: true } }], records: {} } }));
    const found = await run(tools({ fetch: users.fetch }), "gong_list_users") as { users: JsonObject[] };
    expect(found.users[0]).toEqual({ id: "u1", emailAddress: "ada@example.com", firstName: "Ada", lastName: "Lovelace", title: "AE", active: true, managerId: "u0" });
  });
});
