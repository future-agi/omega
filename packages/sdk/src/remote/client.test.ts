// The client for a deployed agent (`connect`): every request it makes is checked against the `/studio/v1` operation
// it stands for (method, path, query, headers and body), and every refusal against the typed error it becomes. No
// server runs: a fake fetch records each request and answers it.
import { randomUUID } from "node:crypto";
import { STUDIO_SERVE_TOKEN_FIX as SERVE_TOKEN_FIX } from "@omega/studio-protocol";
import { describe, expect, it } from "vitest";
import { connect, isRemoteAgentError, RemoteAgentError, type RemoteStreamPart } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";

interface Call {
  readonly url: string;
  readonly path: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

/** A fetch that records every request and answers it with `answer`. */
function recorder(answer: (call: Call) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = String(input);
    const call: Call = {
      url,
      path: url.startsWith(BASE) ? url.slice(BASE.length) : url,
      method: init?.method ?? "GET",
      headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined,
      init
    };
    calls.push(call);
    return answer(call);
  };
  return { calls, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const run = (id: string, status: string, extra: Record<string, unknown> = {}) =>
  ({ id, workflowId: "support", traceId: "trace_1", status, threadId: null, entryId: "support", output: null, steps: [], checkpoints: [], ...extra });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

async function drain(stream: AsyncIterable<RemoteStreamPart>): Promise<RemoteStreamPart[]> {
  const parts: RemoteStreamPart[] = [];
  for await (const part of stream) parts.push(part);
  return parts;
}

/** A blocking call sends the caller's signal joined with the connect bound: the same signal, or one that is not aborted unless the caller's is. */
function joinsCaller(sent: AbortSignal | null | undefined, caller: AbortSignal | undefined): void {
  if (sent === caller) return;
  expect(sent).toBeInstanceOf(AbortSignal);
  expect(sent?.aborted).toBe(caller?.aborted ?? false);
}

describe("connect", () => {
  it("is part of the package root: connect, asTool, RemoteAgentError and isRemoteAgentError", async () => {
    const sdk = await import("../index.js") as Record<string, unknown> & { PUBLIC_SDK_VALUE_EXPORTS: readonly string[] };
    for (const name of ["connect", "asTool", "RemoteAgentError", "isRemoteAgentError"]) {
      expect(typeof sdk[name], name).toBe("function");
      expect(sdk.PUBLIC_SDK_VALUE_EXPORTS, name).toContain(name);
    }
  });

  it("sends the token as a bearer header on every request, never in the URL, and omits browser credentials", async () => {
    const { calls, fetch } = recorder(() => json(200, { protocol: "omega-studio/1" }));
    const client = connect("https://agent.example/", { token: TOKEN, fetch });
    expect(client.url).toBe("https://agent.example");
    await client.info();
    await client.entries();
    expect(calls.map((call) => call.url)).toEqual(["https://agent.example/studio/v1/info", "https://agent.example/studio/v1/entries"]);
    for (const call of calls) {
      expect(call.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
      expect(call.headers.get("accept")).toBe("application/json");
      expect(call.init?.credentials).toBe("omit");
      expect(call.url).not.toContain(TOKEN);
    }
  });

  it("keeps a base path and drops trailing slashes", async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const client = connect(`${BASE}//`, { token: TOKEN, fetch });
    expect(client.url).toBe(BASE);
    await client.info();
    expect(calls[0]!.url).toBe(`${BASE}/studio/v1/info`);
  });

  it("refuses a URL or token it cannot use, without echoing either", () => {
    const cases: Array<[unknown, unknown, string]> = [
      ["ftp://agent.example", TOKEN, "invalid_url"],
      ["agent.example", TOKEN, "invalid_url"],
      [42, TOKEN, "invalid_url"],
      ["https://user:url-secret@agent.example", TOKEN, "invalid_url"],
      ["https://agent.example/?key=url-secret", TOKEN, "invalid_url"],
      ["https://agent.example/#url-secret", TOKEN, "invalid_url"],
      [BASE, "", "invalid_token"],
      [BASE, "   ", "invalid_token"],
      [BASE, undefined, "invalid_token"],
      [BASE, `${TOKEN}\n`, "invalid_token"],
      [BASE, `${TOKEN} x`, "invalid_token"]
    ];
    for (const [url, token, code] of cases) {
      let caught: unknown;
      try { connect(url as string, { token: token as string }); } catch (error) { caught = error; }
      expect(isRemoteAgentError(caught, code), `${code} for ${String(url)}`).toBe(true);
      const message = (caught as Error).message;
      expect(message).not.toContain("url-secret");
      expect(message).not.toContain(TOKEN);
    }
    let missing: unknown;
    try { connect(BASE, undefined as never); } catch (error) { missing = error; }
    expect(isRemoteAgentError(missing, "invalid_token")).toBe(true);
  });

  it("refuses the token's sha256 digest, which the server keeps to check tokens against, and says it is not the bearer token", () => {
    for (const digest of [`sha256:${"ab".repeat(32)}`, `sha256:${"AB".repeat(32)}`]) {
      let caught: unknown;
      try { connect(BASE, { token: digest }); } catch (error) { caught = error; }
      expect(isRemoteAgentError(caught, "invalid_token"), digest).toBe(true);
      const message = (caught as Error).message;
      expect(message).toMatch(/digest/);
      expect(message).toMatch(/not the bearer token/);
      // The token comes from the file `omega serve token` writes or the one `omega deploy` prints: the message names both.
      expect(message).toContain("omega serve token");
      expect(message).toContain("omega deploy");
      expect(message).not.toContain(digest.slice("sha256:".length));
      // SDK-MAPS-CANONICAL-CODE: the sentence ends with the fix the server's invalid_token message states.
      expect(message.endsWith(SERVE_TOKEN_FIX), message).toBe(true);
    }
    // A value that only starts like a digest is a token like any other.
    expect(connect(BASE, { token: "sha256:test-token" }).url).toBe(BASE);
  });
});

describe("assistants, threads, runs and interrupts: one request per operation", () => {
  it("assistants: an entry's run presets, with versions, a diff, rollback and a default", async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.assistants.list("support bot");
    await client.assistants.get("p 1");
    await client.assistants.create("support", { name: "Ada", config: { instructions: "Persona: Ada." } });
    await client.assistants.createVersion("p1", { config: { instructions: "Persona: Bo." }, note: "Bo" });
    await client.assistants.activate("p1", 1);
    await client.assistants.diff("p1", 1, 2);
    await client.assistants.setDefault("support", "p1");
    await client.assistants.setDefault("support", null);
    await client.assistants.delete("p1");
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["GET", "/studio/v1/entries/support%20bot/presets", undefined],
      ["GET", "/studio/v1/presets/p%201", undefined],
      ["POST", "/studio/v1/entries/support/presets", { name: "Ada", config: { instructions: "Persona: Ada." } }],
      ["POST", "/studio/v1/presets/p1/versions", { config: { instructions: "Persona: Bo." }, note: "Bo" }],
      ["POST", "/studio/v1/presets/p1/activate", { version: 1 }],
      ["GET", "/studio/v1/presets/p1/diff?from=1&to=2", undefined],
      ["POST", "/studio/v1/entries/support/presets/default", { presetId: "p1" }],
      ["GET", "/studio/v1/entries/support/presets", undefined],
      ["POST", "/studio/v1/entries/support/presets/default", { presetId: null }],
      ["GET", "/studio/v1/entries/support/presets", undefined],
      ["DELETE", "/studio/v1/presets/p1", undefined]
    ]);
    expect(calls[2]!.headers.get("content-type")).toBe("application/json");
  });

  it("answers 201 for a created assistant or thread", async () => {
    const preset = { id: "p1", entryId: "support", name: "Ada", activeVersion: 1, latestVersion: 1 };
    const { fetch } = recorder((call) => json(201, call.path.endsWith("/presets") ? preset : { id: "t1", entryId: null }));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.assistants.create("support", { name: "Ada", config: {} })).toEqual(preset);
    expect(await client.threads.create()).toEqual({ id: "t1", entryId: null });
  });

  it("threads: create, search, read, rename, delete, state, history and copy", async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.threads.create({ entryId: "support", name: "Ticket 7", metadata: { team: "a" } }, { idempotencyKey: "thread-key-1" });
    await client.threads.list({ search: "ticket", entry: "support", status: "busy", metadata: { team: "a" }, sort: "name", order: "asc", limit: 5, offset: 10 });
    await client.threads.list();
    await client.threads.get("t 1");
    await client.threads.update("t1", { name: "Ticket 8" });
    await client.threads.delete("t1");
    await client.threads.state("t1");
    await client.threads.history("t1", { limit: 2, before: "c1" });
    await client.threads.history("t1");
    await client.threads.copy("t1", { name: "Copy" });
    expect(calls.map((call) => [call.method, call.path.split("?")[0], call.body])).toEqual([
      ["POST", "/studio/v1/threads", { entryId: "support", name: "Ticket 7", metadata: { team: "a" } }],
      ["GET", "/studio/v1/threads", undefined],
      ["GET", "/studio/v1/threads", undefined],
      ["GET", "/studio/v1/threads/t%201", undefined],
      ["PATCH", "/studio/v1/threads/t1", { name: "Ticket 8" }],
      ["DELETE", "/studio/v1/threads/t1", undefined],
      ["GET", "/studio/v1/threads/t1/state", undefined],
      ["GET", "/studio/v1/threads/t1/history", undefined],
      ["GET", "/studio/v1/threads/t1/history", undefined],
      ["POST", "/studio/v1/threads/t1/copy", { name: "Copy" }]
    ]);
    expect(calls[0]!.headers.get("idempotency-key")).toBe("thread-key-1");
    expect(Object.fromEntries(new URL(calls[1]!.url).searchParams)).toEqual({
      search: "ticket", entry: "support", status: "busy", metadata: "{\"team\":\"a\"}", sort: "name", order: "asc", limit: "5", offset: "10"
    });
    expect(calls[2]!.url).toBe(`${BASE}/studio/v1/threads`);
    expect(Object.fromEntries(new URL(calls[7]!.url).searchParams)).toEqual({ limit: "2", before: "c1" });
    expect(calls[8]!.url).toBe(`${BASE}/studio/v1/threads/t1/history`);
  });

  it("runs: background or waited, stateless or on a thread, then read, joined and cancelled", async () => {
    const { calls, fetch } = recorder((call) => {
      if (call.method === "POST" && call.headers.get("prefer") === "respond-async") return json(202, run("r1", "running"));
      return json(200, run("r1", "succeeded", { output: "done" }));
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const request = { entry: "support", input: { question: "q" }, preset: { id: "p1", version: 2 }, multitaskStrategy: "enqueue" as const };
    expect((await client.runs.create(request)).status).toBe("running");
    await client.runs.create({ input: "hi" }, { threadId: "t 1", idempotencyKey: "run-key-1" });
    expect(await client.runs.wait({ input: "hi" })).toMatchObject({ status: "succeeded", output: "done" });
    await client.runs.wait({ input: "hi" }, { threadId: "t1" });
    await client.runs.get("r1");
    await client.runs.list();
    await client.runs.list({ threadId: "t1" });
    await client.runs.join("r1");
    await client.runs.cancel("r1");
    await client.runs.cancel("r1", "rollback");
    await client.runs.state("r1");
    expect(calls.map((call) => [call.method, call.path, call.headers.get("prefer")])).toEqual([
      ["POST", "/studio/v1/runs", "respond-async"],
      ["POST", "/studio/v1/threads/t%201/runs", "respond-async"],
      ["POST", "/studio/v1/runs", "respond-early"],
      ["POST", "/studio/v1/threads/t1/runs", "respond-early"],
      ["GET", "/studio/v1/runs/r1", null],
      ["GET", "/studio/v1/runs", null],
      ["GET", "/studio/v1/threads/t1/runs", null],
      ["GET", "/studio/v1/runs/r1/join", "respond-early"],
      ["POST", "/studio/v1/runs/r1/cancel", null],
      ["POST", "/studio/v1/runs/r1/cancel?action=rollback", null],
      ["GET", "/studio/v1/runs/r1/state", null]
    ]);
    expect(calls[0]!.body).toEqual(request);
    expect(calls[1]!.headers.get("idempotency-key")).toBe("run-key-1");
    expect(calls[2]!.body).toEqual({ input: "hi" });
    expect(calls[8]!.body).toEqual({});
  });

  it("wait: a run the server accepted queued (a delay, or a busy thread) is joined until it ends", async () => {
    const { calls, fetch } = recorder((call) =>
      call.path.endsWith("/join") ? json(200, run("r1", "succeeded", { output: "later" })) : json(200, run("r1", "queued")));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.runs.wait({ input: "later", afterSeconds: 1 })).toMatchObject({ status: "succeeded", output: "later" });
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual(["POST /studio/v1/runs", "GET /studio/v1/runs/r1/join"]);
  });

  it("passes a caller's signal to the request, and a stopped request rejects with the caller's reason", async () => {
    const controller = new AbortController();
    const { calls, fetch } = recorder((call) => {
      if (call.init?.signal?.aborted === true) throw call.init.signal.reason;
      return json(200, run("r1", "succeeded"));
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.runs.wait({ input: "hi" }, { signal: controller.signal });
    joinsCaller(calls[0]!.init?.signal, controller.signal);
    controller.abort(new Error("stopped by the caller"));
    await expect(client.runs.join("r1", { signal: controller.signal })).rejects.toThrow("stopped by the caller");
  });

  it("cancel takes a signal of its own, so it can be sent after the caller's has fired", async () => {
    const { calls, fetch } = recorder(() => json(200, run("r1", "cancelled")));
    const client = connect(BASE, { token: TOKEN, fetch });
    const own = new AbortController();
    expect(await client.runs.cancel("r1", "interrupt", { signal: own.signal })).toMatchObject({ id: "r1", status: "cancelled" });
    await client.runs.cancel("r1", "rollback", { signal: own.signal });
    expect(calls.map((call) => [call.method, call.path, call.body])).toEqual([
      ["POST", "/studio/v1/runs/r1/cancel", {}],
      ["POST", "/studio/v1/runs/r1/cancel?action=rollback", {}]
    ]);
    for (const call of calls) expect(call.init?.signal).toBe(own.signal);
  });

  it("interrupts: list, read and resolve the pauses that wait on a person", async () => {
    const { calls, fetch } = recorder(() => json(200, {}));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.interrupts.list({ status: "all", runId: "r1" });
    await client.interrupts.list();
    await client.interrupts.get("i1");
    await client.interrupts.resolve("i1", { decision: "reject", reason: "Not this one." }, { background: true, idempotencyKey: "decide-1" });
    expect(calls.map((call) => [call.method, call.path.split("?")[0], call.body])).toEqual([
      ["GET", "/studio/v1/interrupts", undefined],
      ["GET", "/studio/v1/interrupts", undefined],
      ["GET", "/studio/v1/interrupts/i1", undefined],
      ["POST", "/studio/v1/interrupts/i1/resolve", { decision: "reject", reason: "Not this one." }]
    ]);
    expect(Object.fromEntries(new URL(calls[0]!.url).searchParams)).toEqual({ status: "all", runId: "r1" });
    expect(calls[1]!.url).toBe(`${BASE}/studio/v1/interrupts`);
    expect([calls[3]!.headers.get("prefer"), calls[3]!.headers.get("idempotency-key")]).toEqual(["respond-async", "decide-1"]);
  });

  it("request: any other operation with the same token and errors, but only a path on this server", async () => {
    const { calls, fetch } = recorder(() => json(200, { runId: "r1" }));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.request("GET", "/studio/v1/runs/r1/totals")).toEqual({ runId: "r1" });
    await client.request("PUT", "/studio/v1/runs/r1/breakpoints", { body: { before: ["review"] }, headers: { authorization: `Bearer ${TOKEN}` } });
    expect(calls.map((call) => [call.method, call.url, call.body])).toEqual([
      ["GET", `${BASE}/studio/v1/runs/r1/totals`, undefined],
      ["PUT", `${BASE}/studio/v1/runs/r1/breakpoints`, { before: ["review"] }]
    ]);
    expect(calls[1]!.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
    expect(await refusal(client.request("GET", "/studio/v1/custom", { headers: { authorization: "Bearer other" } }))).toMatchObject({ code: "invalid_request", status: null });
    for (const path of ["studio/v1/info", "//other.example/x", "https://other.example/x", ""]) {
      expect(await refusal(client.request("GET", path)), path).toMatchObject({ code: "invalid_request", status: null });
    }
    expect(calls).toHaveLength(2);
  });
});

describe("redirects", () => {
  it("follows none: every request and stream asks fetch not to, and a redirect is refused with redirect_refused, naming neither URL", async () => {
    const elsewhere = "https://other.example/studio/v1";
    const { calls, fetch } = recorder((call) => call.path === "/studio/v1/info"
      ? json(200, { protocol: "omega-studio/1" })
      : new Response(null, { status: call.method === "POST" ? 308 : 307, headers: { location: `${elsewhere}${call.path}` } }));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.info();
    const moved = await refusal(client.runs.create({ input: { order: 7 } }));
    const movedStream = await refusal(drain(client.runs.joinStream("r1", { reconnectDelayMs: 1 })));
    expect([moved.status, moved.code]).toEqual([308, "redirect_refused"]);
    expect([movedStream.status, movedStream.code]).toEqual([307, "redirect_refused"]);
    for (const error of [moved, movedStream]) {
      for (const text of [error.message, JSON.stringify(error.details ?? null)]) {
        expect(text).not.toContain("other.example");
        expect(text).not.toContain("agent.example");
      }
    }
    // A refused redirect is final: the stream does not try it again.
    expect(calls.map((call) => `${call.method} ${call.path}`)).toEqual([
      "GET /studio/v1/info", "POST /studio/v1/runs", "GET /studio/v1/runs/r1/stream"
    ]);
    for (const call of calls) expect(call.init?.redirect, `${call.method} ${call.path}`).toBe("manual");
  });
});

describe("typed errors", () => {
  it("SDK-SERVER-401-INVALID-TOKEN a server's 401 invalid_token keeps its wire code and reads as an auth failure with the next step", async () => {
    const { calls, fetch } = recorder(() => json(401, { error: { code: "invalid_token",
      message: `This request's bearer token is not accepted by this agent server. ${SERVE_TOKEN_FIX}` } }));
    const error = await refusal(connect(BASE, { token: TOKEN, fetch }).info());
    expect(calls).toHaveLength(1);
    expect([error.status, error.code]).toEqual([401, "invalid_token"]);
    expect(isRemoteAgentError(error, "invalid_token")).toBe(true);
    expect(error.message).toBe("The agent server refused the token for GET /studio/v1/info (401 invalid_token). Pass the bearer token this server was started with: connect(url, { token }).");
    expect(error.message).not.toContain(TOKEN);
  });

  it("a refusal is a RemoteAgentError with the server's status, code and details", async () => {
    const { fetch } = recorder((call) => {
      if (call.path === "/studio/v1/threads/gone") {
        return json(404, { error: { code: "thread_not_found", message: "thread gone was not found", details: { threadId: "gone" } } });
      }
      if (call.path === "/studio/v1/info") {
        return json(401, { error: { code: "unauthorized", message: "This request carries no valid bearer token for this agent server." } });
      }
      if (call.path === "/studio/v1/entries") return new Response("<html>Bad gateway</html>", { status: 502 });
      return new Response("{not json", { status: 200 });
    });
    const client = connect(BASE, { token: TOKEN, fetch });
    const missing = await refusal(client.threads.get("gone"));
    expect([missing.status, missing.code, missing.details]).toEqual([404, "thread_not_found", { threadId: "gone" }]);
    expect(missing.message).toContain("thread gone was not found");
    expect(missing.name).toBe("RemoteAgentError");
    expect(missing).toBeInstanceOf(Error);
    expect(isRemoteAgentError(missing)).toBe(true);
    expect(isRemoteAgentError(missing, "thread_not_found")).toBe(true);
    expect(isRemoteAgentError(missing, "not_found")).toBe(false);
    expect(isRemoteAgentError(new Error("thread_not_found"))).toBe(false);
    const unauthorized = await refusal(client.info());
    expect([unauthorized.status, unauthorized.code]).toEqual([401, "unauthorized"]);
    expect(unauthorized.message).toMatch(/token/);
    // A 401 "unauthorized" (no credential, or any 401 of a project-auth deployment) is an auth failure that names the next step.
    expect(unauthorized.message).toContain("(401 unauthorized)");
    expect(unauthorized.message).toContain("connect(url, { token })");
    const gateway = await refusal(client.entries());
    expect([gateway.status, gateway.code]).toEqual([502, "http_502"]);
    const garbled = await refusal(client.runs.get("r1"));
    expect([garbled.status, garbled.code]).toEqual([200, "invalid_response"]);
  });

  it("a server that cannot be reached is a network_error with no status", async () => {
    const client = connect(BASE, { token: TOKEN, fetch: async () => { throw new TypeError("fetch failed"); } });
    const offline = await refusal(client.info());
    expect([offline.status, offline.code]).toEqual([null, "network_error"]);
    expect(offline.message).toMatch(/could not reach/i);
  });

  describe.each(["JSON", "SSE"] as const)("F31 %s refusal code provenance", (transport) => {
    async function rejected(token: string, answer: () => Response): Promise<RemoteAgentError> {
      const { calls, fetch } = recorder(answer);
      const client = connect(BASE, { token, fetch });
      const error = await refusal(transport === "JSON"
        ? client.info()
        : drain(client.runs.joinStream("r1", { maxReconnects: 0 })));
      expect(calls).toHaveLength(1);
      return error;
    }

    // Deliberately nonsecret, including characters changed by JSON and percent encoding.
    const synthetic = 'synthetic+f31/"\\=';
    it.each([
      ["raw", synthetic],
      ["JSON-escaped", JSON.stringify(synthetic).slice(1, -1)],
      ["percent-encoded", encodeURIComponent(synthetic)]
    ])("masks a wire code's %s spelling without changing status, message or details masking", async (_label, spelling) => {
      const error = await rejected(synthetic, () => json(400, { error: {
        code: `wire_${spelling}_refused`, message: `echo ${spelling}`,
        details: { echo: spelling, nested: [{ echo: spelling }], count: 7 }
      } }));
      expect(error.status).toBe(400);
      expect(error.code).toBe("wire_[redacted]_refused");
      expect(isRemoteAgentError(error, "wire_[redacted]_refused")).toBe(true);
      expect(JSON.parse(JSON.stringify(error)).code).toBe("wire_[redacted]_refused");
      expect(error.message).toContain("400 wire_[redacted]_refused: echo [redacted]");
      expect(error.details).toEqual({ echo: "[redacted]", nested: [{ echo: "[redacted]" }], count: 7 });
      for (const text of [error.message, String(error), JSON.stringify(error), error.stack ?? ""]) {
        expect(text).not.toContain(spelling);
        expect(text).not.toContain(synthetic);
      }
    });

    it.each([
      ["network_error", "network_error", "[redacted]"],
      ["error", "network_error", "network_[redacted]"],
      ["unauthorized", "unauthorized", "[redacted]"],
      ["http_418", "http_418", "[redacted]"]
    ])("masks familiar-looking WIRE code for synthetic %s", async (token, code, expected) => {
      const error = await rejected(token, () => json(401, { error: { code } }));
      expect([error.status, error.code]).toEqual([401, expected]);
      expect(JSON.parse(JSON.stringify(error)).code).toBe(expected);
      expect(error.message).toContain(`(401 ${expected})`);
    });

    it("preserves an ordinary nonmatching wire code and numeric status", async () => {
      const error = await rejected(synthetic, () => json(409, { error: {
        code: "thread_busy", message: "try later", details: { retry: true }
      } }));
      expect([error.status, error.code, error.details]).toEqual([409, "thread_busy", { retry: true }]);
      expect(isRemoteAgentError(error, "thread_busy")).toBe(true);
      expect(error.message).toContain("409 thread_busy: try later");
    });

    it.each([
      ["unauthorized", 401, "unauthorized"],
      ["authorized", 401, "unauthorized"],
      ["http_418", 418, "http_418"],
      ["418", 418, "http_418"]
    ] as const)("preserves LOCAL fallback classifications overlapping synthetic %s", async (token, status, code) => {
      for (const body of [{}, { error: { code: "" } }, { error: { code: 42 } }]) {
        const error = await rejected(token, () => json(status, body));
        expect([error.status, error.code]).toEqual([status, code]);
        expect(isRemoteAgentError(error, code)).toBe(true);
        expect(JSON.parse(JSON.stringify(error)).code).toBe(code);
      }
      const nonJson = await rejected(token, () => new Response("not JSON", { status }));
      expect([nonJson.status, nonJson.code]).toEqual([status, code]);
    });
  });

  it("F31 preserves LOCAL fixed codes when synthetic values equal or overlap them", async () => {
    for (const token of ["network_error", "error"]) {
      const client = connect(BASE, { token, fetch: async () => { throw new TypeError("offline"); } });
      expect(await refusal(client.info())).toMatchObject({ status: null, code: "network_error" });
    }
    for (const token of ["invalid_request", "request", "invalid_response", "response"]) {
      const { fetch } = recorder(() => new Response("not JSON", { status: 200 }));
      const client = connect(BASE, { token, fetch });
      expect(await refusal(client.request("GET", ""))).toMatchObject({ status: null, code: "invalid_request" });
      expect(await refusal(client.info())).toMatchObject({ status: 200, code: "invalid_response" });
    }
    for (const token of ["redirect_refused", "refused"]) {
      const { fetch } = recorder(() => new Response(null, { status: 307 }));
      const client = connect(BASE, { token, fetch });
      expect(await refusal(client.info())).toMatchObject({ status: 307, code: "redirect_refused" });
      expect(await refusal(drain(client.runs.joinStream("r1")))).toMatchObject({ status: 307, code: "redirect_refused" });
    }
    for (const token of ["stream_failed", "failed"]) {
      const { fetch } = recorder(() => new Response('event: studio.error\ndata: {"error":"synthetic failure"}\n\n', {
        headers: { "content-type": "text/event-stream" }
      }));
      const client = connect(BASE, { token, fetch });
      expect(await refusal(drain(client.runs.joinStream("r1")))).toMatchObject({ status: null, code: "stream_failed" });
    }
  });

  it("no error carries the token: not from the server's words, a network failure or a stream", async () => {
    // A runtime needle with characters that percent-encoding changes, so both spellings are checked.
    const needle = `synthetic+token/${randomUUID()}=`;
    const encoded = encodeURIComponent(needle);
    const sse = { status: 200, headers: { "content-type": "text/event-stream" } };
    const fetch = async (input: string): Promise<Response> => {
      if (input.endsWith("/studio/v1/info")) {
        return json(400, { error: { code: "invalid_request", message: `bad token ${needle} (${encoded})`, details: { token: needle, nested: [{ echo: `Bearer ${needle}` }] } } });
      }
      if (input.endsWith("/studio/v1/entries")) throw new TypeError(`connect failed for Bearer ${needle}`);
      if (input.includes("/stream")) {
        return new Response(`event: studio.error\ndata: ${JSON.stringify({ kind: "studio.error", runId: "r1", error: `lost ${needle}` })}\n\n`, sse);
      }
      return json(401, { error: { code: "unauthorized", message: `token ${needle} refused` } });
    };
    const client = connect(BASE, { token: needle, fetch });
    const errors = [
      await refusal(client.info()),
      await refusal(client.entries()),
      await refusal(client.threads.get("t1")),
      await refusal(drain(client.runs.joinStream("r1")))
    ];
    expect(errors.map((error) => error.code)).toEqual(["invalid_request", "network_error", "unauthorized", "stream_failed"]);
    for (const error of errors) {
      for (const text of [error.message, String(error), JSON.stringify(error), error.stack ?? "", JSON.stringify(error.details ?? null)]) {
        expect(text).not.toContain(needle);
        expect(text).not.toContain(encoded);
      }
    }
    expect(errors[0]!.message).toContain("[redacted]");
  });
});
