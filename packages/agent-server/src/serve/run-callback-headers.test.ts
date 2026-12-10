// Real front server, real worker and real SQLite; only callback fetch is injected (no external HTTPS).
// Synthetic header markers must reach the receiver but never the worker, persisted notices or public diagnostics.
import { existsSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore, StudioWorkerHost } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const HEADERS_ENV = "OMEGA_RUN_CALLBACK_HEADERS_FILE";
const WEBHOOK = "https://hooks.example.com/omega/header-test";
const REFUSED = "https://other.example.com/omega/header-test";
const HEADER_NAME = "x-callback-private";
const HEADER_VALUE = "synthetic_callback_header_value_never_in_diagnostics";
const AUTH_VALUE = "synthetic_callback_authorization_never_in_diagnostics";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});

interface Received { readonly url: string; readonly headers: Headers; readonly body: string }
type Outcome = "success" | "network error" | "HTTP 500" | "HTTP 400" | "timeout";
function captureLogs(lines: string[]): void {
  for (const method of ["debug", "log", "info", "warn", "error"] as const) {
    vi.spyOn(console, method).mockImplementation((...args: unknown[]) => { lines.push(args.map(String).join(" ")); });
  }
  for (const stream of [process.stdout, process.stderr]) {
    vi.spyOn(stream, "write").mockImplementation((chunk: string | Uint8Array, encodingOrCallback?: BufferEncoding | ((error?: Error | null) => void), callback?: (error?: Error | null) => void) => {
      lines.push(String(chunk));
      const done = typeof encodingOrCallback === "function" ? encodingOrCallback : callback;
      done?.();
      return true;
    });
  }
}
function receiver(outcome: Outcome): Received[] {
  const nativeFetch = globalThis.fetch;
  const received: Received[] = [];
  vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
    const url = String(input);
    if (url !== WEBHOOK && url !== REFUSED) return nativeFetch(input, init);
    received.push({ url, headers: new Headers(init?.headers), body: String(init?.body) });
    // The injected receiver echoes both private values in failures to exercise error sanitization, not just happy-path omission.
    if (outcome === "network error") throw new Error(`${HEADER_NAME}=${HEADER_VALUE}; authorization=${AUTH_VALUE}`);
    if (outcome === "timeout") return new Promise<Response>((_resolve, reject) => {
      const abort = () => reject(new Error(`${HEADER_VALUE}; ${AUTH_VALUE}`));
      if (init?.signal?.aborted) abort(); else init?.signal?.addEventListener("abort", abort, { once: true });
    });
    if (outcome === "success") return new Response(null, { status: 204 });
    return new Response(JSON.stringify({ error: { code: HEADER_VALUE, message: `${HEADER_NAME}=${HEADER_VALUE}; ${AUTH_VALUE}` } }),
      { status: outcome === "HTTP 500" ? 500 : 400 });
  });
  return received;
}
async function serve(): Promise<{
  handle: AgentServerHandle; store: StudioDevStore; workerEnv: NodeJS.ProcessEnv | undefined; env: NodeJS.ProcessEnv;
  headersFile: string; signingFile: string; close(): Promise<void>;
  call(method: string, route: string, body?: unknown): Promise<{ status: number; body: any; text: string }>;
}> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-serve-callback-headers-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const headersFile = path.join(dir, "headers-once");
  const signingFile = path.join(dir, "signing-once");
  writeFileSync(headersFile, JSON.stringify({ [HEADER_NAME]: HEADER_VALUE, Authorization: AUTH_VALUE }), { mode: 0o400 });
  writeFileSync(signingFile, "synthetic-callback-signing-key", { mode: 0o400 });
  const env: NodeJS.ProcessEnv = { OMEGA_DEPLOY_REVISION: "7", OMEGA_RUN_CALLBACK_ORIGINS: new URL(WEBHOOK).origin,
    OMEGA_RUN_CALLBACK_SECRET_FILE: signingFile, [HEADERS_ENV]: headersFile };
  vi.stubEnv(HEADERS_ENV, headersFile);
  const token = mintServeToken();
  const opens = vi.spyOn(StudioDevStore, "open");
  const starts = vi.spyOn(StudioWorkerHost, "start");
  let handle: AgentServerHandle;
  let store: StudioDevStore;
  let workerEnv: NodeJS.ProcessEnv | undefined;
  try {
    handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "store.sqlite"), env,
      graceMs: 100, runEventsFlushMs: 25 });
    let closed = false;
    const close = async () => { if (!closed) { closed = true; await handle.close(); } };
    cleanups.push(close);
    store = await opens.mock.results[0]!.value as StudioDevStore;
    workerEnv = starts.mock.calls[0]?.[0].env;
    return {
      handle, store, workerEnv, env, headersFile, signingFile, close,
      call: async (method, route, body) => {
        const response = await fetch(handle.url + route, {
          method, headers: { authorization: `Bearer ${token}`, ...(body === undefined ? {} : { "content-type": "application/json" }) },
          ...(body === undefined ? {} : { body: JSON.stringify(body) })
        });
        const text = await response.text();
        let parsed: unknown;
        try { parsed = JSON.parse(text); } catch { parsed = text; }
        return { status: response.status, body: parsed, text };
      }
    };
  } finally { opens.mockRestore(); starts.mockRestore(); }
}
async function until<T>(read: () => T | Promise<T>, done: (value: T) => boolean): Promise<T> {
  const deadline = Date.now() + 20_000;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() >= deadline) throw new Error("timed out waiting for callback state");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
}
function describeError(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
}
function expectPrivate(text: string): void {
  for (const value of [HEADER_VALUE, AUTH_VALUE, HEADER_NAME]) expect(text.includes(value)).toBe(false);
}

describe("static callback headers through omega serve", () => {
  for (const outcome of ["success", "network error", "HTTP 500", "HTTP 400", "timeout"] as const) {
    it(`keeps headers out of worker health run views notice rows logs and errors after ${outcome}`, async () => {
      const lines: string[] = [];
      captureLogs(lines);
      const received = receiver(outcome);
      let served: Awaited<ReturnType<typeof serve>> | undefined;
      let runId: string | undefined;
      const surfaces: string[] = [];
      const errors: string[] = [];
      try {
        served = await serve();
        const thread = await served.call("POST", "/studio/v1/threads", { entryId: "greet" });
        expect(thread.body.id).toBeDefined();
        const run = await served.call("POST", `/studio/v1/threads/${thread.body.id}/runs`, { input: "Ada", webhook: WEBHOOK });
        expect(run.status).toBe(200);
        runId = run.body.id as string;
        surfaces.push(run.text);
        const code = outcome === "HTTP 500" ? "http_500" : outcome === "HTTP 400" ? "http_400" : "no_answer";
        const view = await until(() => served!.call("GET", `/studio/v1/runs/${runId}`),
          (answer) => outcome === "success" ? answer.body.policy?.runEvents?.[0]?.state === "sent" : answer.body.policy?.runEvents?.[0]?.code === code);
        expect(view.body.policy.runEvents[0].state).toBe(outcome === "success" ? "sent" : outcome === "HTTP 400" ? "rejected" : "pending");
        const health = await served.call("GET", "/health");
        expect(health.status).toBe(200);
        expect(health.body.run_events).toBe("on");
        surfaces.push(health.text, view.text);
        for (const route of ["/studio/v1/runs", `/studio/v1/threads/${thread.body.id}`, `/studio/v1/threads/${thread.body.id}/runs`, `/studio/v1/runs/${runId}/stream`]) {
          const answer = await served.call("GET", route);
          expect(answer.status).toBe(200);
          surfaces.push(answer.text);
        }
        const rows = served.store.notices.forRun(runId);
        expect(rows).toHaveLength(1);
        surfaces.push(JSON.stringify(rows));
      } catch (error) { errors.push(describeError(error)); }
      finally {
        try { await served?.close(); } catch (error) { errors.push(describeError(error)); }
      }
      // These assertions also run if startup, a public request, delivery or shutdown threw.
      expectPrivate([...surfaces, ...lines, ...errors, ...received.map((item) => item.body)].join("\n"));
      expect(errors).toEqual([]);
      expect(served).toBeDefined();
      expect(runId).toBeDefined();
      expect(surfaces.length).toBeGreaterThanOrEqual(8);
      const attempts = received.filter((item) => JSON.parse(item.body).run.id === runId);
      expect(attempts.length).toBeGreaterThan(0);
      for (const attempt of attempts) {
        expect(attempt.url).toBe(WEBHOOK);
        // Positive receipt prevents a false privacy pass if the configuration or forwarding silently drops the values.
        expect(attempt.headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
        expect(attempt.headers.get("authorization")).toBe(AUTH_VALUE);
      }
      expect(existsSync(served!.headersFile)).toBe(false);
      expect(existsSync(served!.signingFile)).toBe(false);
      expect(served!.env[HEADERS_ENV]).toBeUndefined();
      expect(process.env[HEADERS_ENV]).toBeUndefined();
      expect(served!.workerEnv).toBeDefined();
      expect(served!.workerEnv?.[HEADERS_ENV]).toBeUndefined();
      expect(served!.workerEnv?.OMEGA_RUN_CALLBACK_SECRET_FILE).toBeUndefined();
      expect(served!.workerEnv?.OMEGA_RUN_CALLBACK_ORIGINS).toBeUndefined();
      expectPrivate(JSON.stringify(served!.workerEnv ?? {}));
    }, 60_000);
  }

  it("refuses an origin outside ORIGINS with no request or extra headers while an allowed control receives them", async () => {
    const lines: string[] = [];
    captureLogs(lines);
    const received = receiver("success");
    const served = await serve();
    try {
      const allowed = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: WEBHOOK });
      expect(allowed.status).toBe(200);
      await until(() => served.call("GET", `/studio/v1/runs/${allowed.body.id}`), (view) => view.body.policy?.runEvents?.[0]?.state === "sent");
      const before = (await served.call("GET", "/studio/v1/runs")).body.runs.length;
      const beforeRequests = received.length;
      const answer = await served.call("POST", "/studio/v1/runs", { entry: "greet", input: "Ada", webhook: REFUSED });
      expect(answer.status).toBe(400);
      expect(answer.body.error.code).toBe("webhook_unavailable");
      expect(answer.body.error.message).toMatch(/direct callback.*allowlist/i);
      expect((await served.call("GET", "/studio/v1/runs")).body.runs.length).toBe(before);
      expect(received).toHaveLength(beforeRequests);
      expect(received.some((item) => item.url === REFUSED)).toBe(false);
      expectPrivate(answer.text + lines.join("\n"));
      const control = received.find((item) => JSON.parse(item.body).run.id === allowed.body.id);
      expect(control).toBeDefined();
      expect(control!.headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
      expect(control!.headers.get("authorization")).toBe(AUTH_VALUE);
    } finally { await served.close(); }
  }, 60_000);
});
