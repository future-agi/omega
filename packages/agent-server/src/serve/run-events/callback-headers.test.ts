// Static direct-callback headers: source-only RED packet. All values below are synthetic test fixtures.
// The credential intersection keeps this suite compilable on the pre-feature base; assertions, not imports, fail.
import { createHmac } from "node:crypto";
import { existsSync, mkdtempSync, readFileSync, rmSync, unlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { StudioDevStore } from "@omega/studio";
import { afterEach, describe, expect, it, vi } from "vitest";
import { readServeRunEvents, withoutRunEventsCredential, type ServeRunEventsCredential } from "./config.js";
import { RUN_EVENTS_USER_AGENT, ServeRunEventsSender } from "./sender.js";

const HEADERS_ENV = "OMEGA_RUN_CALLBACK_HEADERS_FILE";
const ORIGIN = "https://hooks.example.com";
const WEBHOOK = `${ORIGIN}/callback`;
const HEADER_NAME = "x-callback-private";
const HEADER_VALUE = "synthetic_callback_header_value_never_in_diagnostics";
const SIGNING_KEY = "synthetic-callback-signing-key";
type HeaderCredential = ServeRunEventsCredential & { readonly directHeaders?: Readonly<Record<string, string>> };
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => {
  try { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); }
  finally { vi.restoreAllMocks(); vi.unstubAllGlobals(); vi.unstubAllEnvs(); }
});

function directory(): string {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-callback-headers-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}
function oneShot(content: string): string {
  const file = path.join(directory(), "one-shot");
  writeFileSync(file, content, { mode: 0o400 });
  return file;
}
function directEnv(raw?: string): NodeJS.ProcessEnv {
  return {
    OMEGA_DEPLOY_REVISION: "7", OMEGA_RUN_CALLBACK_ORIGINS: ORIGIN,
    OMEGA_RUN_CALLBACK_SECRET_FILE: oneShot(SIGNING_KEY),
    ...(raw === undefined ? {} : { [HEADERS_ENV]: oneShot(raw) })
  };
}
function centralEnv(): NodeJS.ProcessEnv {
  return {
    OMEGA_DEPLOY_REVISION: "7", OMEGA_RUN_EVENTS_URL: "https://relay.example.com/events",
    OMEGA_RUN_EVENTS_KEY_ID: "synthetic-central-key-id", OMEGA_RUN_EVENTS_SECRET_FILE: oneShot("synthetic-central-secret")
  };
}
function caught(action: () => unknown): unknown {
  try { action(); return undefined; } catch (error) { return error; }
}
function diagnostic(error: unknown): string {
  return error instanceof Error ? `${error.name}: ${error.message}\n${error.stack ?? ""}` : String(error);
}
function expectPrivate(text: string, extra: readonly string[] = []): void {
  for (const value of [HEADER_VALUE, ...extra]) expect(text.includes(value)).toBe(false);
}
function refuses(raw: string, name?: string, extraValues: readonly string[] = []): void {
  const env = directEnv(raw);
  const file = env[HEADERS_ENV]!;
  vi.stubEnv(HEADERS_ENV, file);
  const warnings: string[] = [];
  captureLogs(warnings);
  const error = caught(() => readServeRunEvents(env, { warn: (line) => warnings.push(line) }));
  expect(error).toBeInstanceOf(Error);
  const message = (error as Error).message;
  expect(message).toContain(HEADERS_ENV);
  if (name !== undefined) expect(message.toLowerCase()).toContain(name.toLowerCase());
  expectPrivate(diagnostic(error) + warnings.join("\n"), [file, ...extraValues]);
  expect(existsSync(file)).toBe(false);
  expect(env[HEADERS_ENV]).toBeUndefined();
  expect(process.env[HEADERS_ENV]).toBeUndefined();
}
function loaded(raw: string): Readonly<Record<string, string>> {
  const events = readServeRunEvents(directEnv(raw));
  expect(events.state).toBe("on");
  const headers = (events.credential as HeaderCredential | undefined)?.directHeaders;
  expect(headers).toBeDefined();
  return headers!;
}

const RESERVED = [
  "content-type", "content-length", "host", "user-agent", "idempotency-key", "x-omega-signature",
  "connection", "transfer-encoding", "expect", "upgrade", "te", "trailer", "keep-alive", "proxy-authorization"
];

describe("static callback headers configuration", () => {
  it("consumes the file once and keeps headers only on the credential while stripping both environments", () => {
    const env = directEnv(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE, Authorization: "synthetic-authorization-value" }));
    const file = env[HEADERS_ENV]!;
    vi.stubEnv(HEADERS_ENV, file);
    const removed: string[] = [];
    const warnings: string[] = [];
    const events = readServeRunEvents(env, { unlink: (name) => { removed.push(name); unlinkSync(name); }, warn: (line) => warnings.push(line) });
    expect(events.state).toBe("on");
    expect((events.credential as HeaderCredential).directHeaders).toBeDefined();
    const headers = new Headers((events.credential as HeaderCredential).directHeaders);
    expect(headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
    expect(headers.get("authorization")).toBe("synthetic-authorization-value");
    expect(removed.filter((name) => name === file)).toHaveLength(1);
    expect(existsSync(file)).toBe(false);
    expect(env[HEADERS_ENV]).toBeUndefined();
    expect(process.env[HEADERS_ENV]).toBeUndefined();
    expect(events.notices).not.toHaveProperty("directHeaders");
    expectPrivate(JSON.stringify({ ...events, credential: undefined, warnings }), ["synthetic-authorization-value", file]);
  });

  it("strips the headers file from a worker copy without mutating the original environment", () => {
    const env = { ...directEnv(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE })), KEEP: "yes" };
    const file = env[HEADERS_ENV];
    const worker = withoutRunEventsCredential(env);
    expect(worker[HEADERS_ENV]).toBeUndefined();
    expect(worker.OMEGA_RUN_CALLBACK_ORIGINS).toBeUndefined();
    expect(worker.OMEGA_RUN_CALLBACK_SECRET_FILE).toBeUndefined();
    expect(worker.KEEP).toBe("yes");
    expect(env[HEADERS_ENV]).toBe(file);
    expect(existsSync(file!)).toBe(true);
  });

  it("fails closed when only the headers file cannot be removed and suppresses the unlink error details", () => {
    const env = directEnv(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE }));
    const file = env[HEADERS_ENV]!;
    const secretFile = env.OMEGA_RUN_CALLBACK_SECRET_FILE!;
    vi.stubEnv(HEADERS_ENV, file);
    const attempted: string[] = [];
    const error = caught(() => readServeRunEvents(env, { unlink: (name) => {
      attempted.push(name);
      if (name === file) throw new Error(`${HEADER_VALUE} ${file}`);
      unlinkSync(name);
    } }));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(HEADERS_ENV);
    expectPrivate(diagnostic(error), [file]);
    expect(attempted.filter((name) => name === file)).toHaveLength(1);
    expect(existsSync(secretFile)).toBe(false);
    expect(existsSync(file)).toBe(true);
    expect(env[HEADERS_ENV]).toBeUndefined();
    expect(process.env[HEADERS_ENV]).toBeUndefined();
  });

  it("fails closed for a missing unreadable or empty headers-file path", () => {
    const dir = directory();
    for (const file of [path.join(dir, "missing"), dir, ""]) {
      const env = { ...directEnv(), [HEADERS_ENV]: file };
      vi.stubEnv(HEADERS_ENV, file);
      const error = caught(() => readServeRunEvents(env));
      expect(error).toBeInstanceOf(Error);
      expect((error as Error).message).toContain(HEADERS_ENV);
      expectPrivate(diagnostic(error), [dir]);
      expect(env[HEADERS_ENV]).toBeUndefined();
      expect(process.env[HEADERS_ENV]).toBeUndefined();
    }
  });

  it("rejects a headers file without either delivery mode after consuming it", () => {
    const file = oneShot(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE }));
    const env: NodeJS.ProcessEnv = { OMEGA_DEPLOY_REVISION: "7", [HEADERS_ENV]: file };
    vi.stubEnv(HEADERS_ENV, file);
    const error = caught(() => readServeRunEvents(env));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(HEADERS_ENV);
    expectPrivate(diagnostic(error), [file]);
    expect(existsSync(file)).toBe(false);
    expect(env[HEADERS_ENV]).toBeUndefined();
    expect(process.env[HEADERS_ENV]).toBeUndefined();
  });

  it("rejects a headers file in central mode after consuming both files", () => {
    const file = oneShot(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE }));
    const env = { ...centralEnv(), [HEADERS_ENV]: file };
    const secretFile = env.OMEGA_RUN_EVENTS_SECRET_FILE!;
    const error = caught(() => readServeRunEvents(env));
    expect(error).toBeInstanceOf(Error);
    expect((error as Error).message).toContain(HEADERS_ENV);
    expectPrivate(diagnostic(error), [file]);
    expect(existsSync(file)).toBe(false);
    expect(existsSync(secretFile)).toBe(false);
    expect(env[HEADERS_ENV]).toBeUndefined();
  });

  it("consumes the headers file even when mixed central and direct mode is refused", () => {
    const env = { ...centralEnv(), ...directEnv(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE })) };
    const files = [env[HEADERS_ENV]!, env.OMEGA_RUN_EVENTS_SECRET_FILE!, env.OMEGA_RUN_CALLBACK_SECRET_FILE!];
    const error = caught(() => readServeRunEvents(env));
    expect(error).toBeInstanceOf(Error);
    expectPrivate(diagnostic(error), files);
    for (const file of files) expect(existsSync(file)).toBe(false);
    expect(env[HEADERS_ENV]).toBeUndefined();
  });

  it("rejects malformed JSON and non-object roots without echoing their content", () => {
    for (const raw of ["", `{\"${HEADER_NAME}\":\"${HEADER_VALUE}\",}`, "null", "[]", JSON.stringify([HEADER_VALUE]), JSON.stringify(HEADER_VALUE), "true", "7"]) refuses(raw);
  });

  it("rejects every non-string header value and names only the offending header", () => {
    for (const value of [null, false, 12345, [HEADER_VALUE], { hidden: HEADER_VALUE }]) {
      refuses(JSON.stringify({ [HEADER_NAME]: value }), HEADER_NAME);
    }
  });

  it("rejects an empty headers object", () => { refuses("{}"); });

  it("rejects 33 header entries", () => {
    refuses(JSON.stringify(Object.fromEntries(Array.from({ length: 33 }, (_, i) => [`x-h-${i}`, HEADER_VALUE]))));
  });

  it("rejects names outside RFC token grammar", () => {
    for (const name of ["", "x bad", "x:bad", "x,bad", "x/bad", "x(bad)", "x[bad]", "xé", "x\r\nbad"]) {
      refuses(JSON.stringify({ [name]: HEADER_VALUE }));
    }
  });

  it("rejects all reserved names case-insensitively and the entire x-omega prefix", () => {
    for (const name of [...RESERVED, ...RESERVED.map((name) => name.toUpperCase()), "x-omega-private", "X-OmEgA-", "X-OmEgA-Future"]) {
      refuses(JSON.stringify({ [name]: HEADER_VALUE }), name);
    }
  });

  it("rejects duplicate names after lower-casing without repeating either value", () => {
    for (const raw of [
      JSON.stringify({ "X-Custom": HEADER_VALUE, "x-custom": "synthetic_second_private_value" }),
      `{"x-custom":"${HEADER_VALUE}","x-custom":"synthetic_second_private_value"}`,
      `{"x-custom":"${HEADER_VALUE}","\\u0078-custom":"synthetic_second_private_value"}`
    ]) refuses(raw, "x-custom", ["synthetic_second_private_value"]);
  });

  it("rejects a 65-character header name", () => {
    const name = "x".repeat(65);
    refuses(JSON.stringify({ [name]: HEADER_VALUE }), name);
  });

  for (const [label, control] of [["CR", "\r"], ["LF", "\n"], ["NUL", "\0"]] as const) {
    it(`rejects ${label} in a value at load time`, () => {
      refuses(JSON.stringify({ [HEADER_NAME]: `${HEADER_VALUE}${control}suffix` }), HEADER_NAME);
    });
  }

  it("rejects every other C0 control except TAB", () => {
    for (let code = 1; code < 32; code++) {
      if ([9, 10, 13].includes(code)) continue;
      refuses(JSON.stringify({ [HEADER_NAME]: `${HEADER_VALUE}${String.fromCharCode(code)}suffix` }), HEADER_NAME);
    }
  });

  it("rejects a value of 4097 ASCII bytes", () => {
    const value = "a".repeat(4097);
    refuses(JSON.stringify({ [HEADER_NAME]: value }), HEADER_NAME, [value]);
  });

  it("rejects Latin-1 values including the former UTF-8 boundary fixtures", () => {
    for (const length of [1, 2046, 2048, 2049]) {
      const value = "é".repeat(length);
      refuses(JSON.stringify({ [HEADER_NAME]: value }), HEADER_NAME, [value]);
    }
  });

  for (const [label, character] of [["U+20AC", "€"], ["emoji", "\u{1f600}"], ["DEL", "\u007f"]] as const) {
    it(`rejects ${label} in a value at load time`, () => {
      const value = `${HEADER_VALUE}${character}suffix`;
      refuses(JSON.stringify({ [HEADER_NAME]: value }), HEADER_NAME, [value]);
    });
  }

  it("counts both names and ASCII values in the 16384-byte aggregate cap", () => {
    // 4 names * 4 bytes + 4 values * 4092 bytes = 16384; one extra ASCII byte crosses the cap.
    const entries = Object.fromEntries(["x-a0", "x-a1", "x-a2", "x-a3"].map((name) => [name, "a".repeat(4092)]));
    entries["x-a3"] += "a";
    expect(Object.entries(entries).reduce((n, [name, value]) => n + Buffer.byteLength(name) + Buffer.byteLength(value), 0)).toBe(16385);
    refuses(JSON.stringify(entries), undefined, ["a".repeat(4092)]);
  });

  it("accepts token punctuation TAB empty values and non-reserved similar names", () => {
    const input = { "X-!#$%&'*+-.^_`|~0123456789": "a\tb", "x-empty": "", "x-omegaish": HEADER_VALUE, Authorization: "synthetic-authorization-value" };
    const headers = new Headers(loaded(JSON.stringify(input)));
    for (const [name, value] of Object.entries(input)) expect(headers.get(name)).toBe(value);
  });

  it("accepts exactly 32 entries", () => {
    const input = Object.fromEntries(Array.from({ length: 32 }, (_, i) => [`x-h-${i}`, "v"]));
    expect(Object.entries(loaded(JSON.stringify(input)))).toHaveLength(32);
  });

  it("accepts a 64-character header name", () => {
    const name = "x".repeat(64);
    expect(new Headers(loaded(JSON.stringify({ [name]: HEADER_VALUE }))).get(name)).toBe(HEADER_VALUE);
  });

  it("accepts exactly 4096 ASCII bytes in one value", () => {
    const value = "a".repeat(4096);
    expect(Buffer.byteLength(value)).toBe(4096);
    expect(new Headers(loaded(JSON.stringify({ [HEADER_NAME]: value }))).get(HEADER_NAME)).toBe(value);
  });

  it("accepts exactly 16384 aggregate bytes including names", () => {
    const input = Object.fromEntries(["x-a0", "x-a1", "x-a2", "x-a3"].map((name) => [name, "a".repeat(4092)]));
    expect(Object.entries(input).reduce((n, [name, value]) => n + Buffer.byteLength(name) + Buffer.byteLength(value), 0)).toBe(16384);
    expect(loaded(JSON.stringify(input))).toEqual(input);
  });

  it("consumes headers on check runs and invalid deployment stamps without retaining a credential", () => {
    for (const extra of [{ OMEGA_RUN_SOURCE: "check" }, { OMEGA_DEPLOY_REVISION: "0" }, { OMEGA_DEPLOY_ENV: "Bad Env" }]) {
      const env: NodeJS.ProcessEnv = { ...directEnv(JSON.stringify({ [HEADER_NAME]: HEADER_VALUE })), ...extra };
      const file = env[HEADERS_ENV]!;
      const events = readServeRunEvents(env);
      expect(events.credential).toBeUndefined();
      expect(existsSync(file)).toBe(false);
      expect(env[HEADERS_ENV]).toBeUndefined();
      expectPrivate(JSON.stringify(events), [file]);
    }
  });

  it("leaves direct configuration unchanged when no headers file is named", () => {
    const env = directEnv();
    const file = env.OMEGA_RUN_CALLBACK_SECRET_FILE!;
    expect(readServeRunEvents(env)).toEqual({
      state: "on", notices: { environment: "production", revision: 7, directOrigins: [ORIGIN] },
      credential: { url: "", keyId: "", secret: SIGNING_KEY, directOrigins: [ORIGIN] }
    });
    expect(existsSync(file)).toBe(false);
  });

  it("leaves central configuration unchanged when no headers file is named", () => {
    expect(readServeRunEvents(centralEnv())).toEqual({
      state: "on", notices: { environment: "production", revision: 7 },
      credential: { url: "https://relay.example.com/events", keyId: "synthetic-central-key-id", secret: "synthetic-central-secret" }
    });
  });

  it("stays off when no delivery configuration or headers file is named", () => {
    expect(readServeRunEvents({ OMEGA_DEPLOY_REVISION: "7" })).toEqual({ state: "off" });
  });
});

async function storeWithNotice(direct = true): Promise<{ store: StudioDevStore; noticeId: string; body: string }> {
  const store = await StudioDevStore.open({
    location: path.join(directory(), "store.sqlite"),
    runEvents: { environment: "production", revision: 7, ...(direct ? { directOrigins: [ORIGIN] } : {}) }
  });
  cleanups.push(() => store.close());
  store.policies.setWebhook("run_headers", { webhook: WEBHOOK, webhookContext: null });
  const owner = { pid: process.pid, server: "headers-test", attempt: "attempt_headers" };
  store.index.start({
    id: "run_headers", workflowId: "flow", traceId: "", executionId: "run_headers",
    createdAt: new Date().toISOString(), startedAt: new Date().toISOString(),
    workflow: { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] },
    input: { input: "hi" }, steps: [], checkpoints: []
  }, owner);
  store.index.settle("run_headers", owner, "succeeded", { steps: [], checkpoints: [], at: new Date().toISOString() });
  const row = store.notices.forRun("run_headers")[0]!;
  return { store, noticeId: row.noticeId, body: row.body };
}
function credential(headers: Readonly<Record<string, string>> = { [HEADER_NAME]: HEADER_VALUE }): HeaderCredential {
  return { url: "", keyId: "", secret: SIGNING_KEY, directOrigins: [ORIGIN], directHeaders: headers };
}
function sender(store: StudioDevStore, auth: HeaderCredential, lines: string[] = [], retryMs = 60_000): ServeRunEventsSender {
  const running = new ServeRunEventsSender({ notices: store.notices, credential: auth, pollMs: 5,
    retry: { firstMs: retryMs, maxMs: retryMs }, log: (line) => lines.push(line) });
  cleanups.push(() => running.stop());
  return running;
}
interface Sent { url: string; body: string; headers: Headers; method?: string; redirect?: RequestRedirect }
function record(seen: Sent[], input: Parameters<typeof fetch>[0], init?: RequestInit): void {
  seen.push({ url: String(input), body: String(init?.body), headers: new Headers(init?.headers),
    ...(init?.method === undefined ? {} : { method: init.method }), ...(init?.redirect === undefined ? {} : { redirect: init.redirect }) });
}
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

describe("static callback headers sender", () => {
  it("adds configured headers to the allowed direct POST without changing its body or signature", async () => {
    const { store, noticeId, body } = await storeWithNotice();
    const seen: Sent[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { record(seen, input, init); return new Response(null, { status: 204 }); });
    expect(await sender(store, credential()).flush(1_000)).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]).toMatchObject({ url: WEBHOOK, body, method: "POST", redirect: "error" });
    expect(seen[0]!.headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
    expect(seen[0]!.headers.get("idempotency-key")).toBe(noticeId);
    expect(seen[0]!.headers.get("x-omega-signature")).toBe(`sha256=${createHmac("sha256", SIGNING_KEY).update(body, "utf8").digest("hex")}`);
    expectPrivate(body);
    expect(store.notices.get(noticeId)).toMatchObject({ state: "sent", tries: 1, lastStatus: 204 });
  });

  it("lets fixed transport headers win over conflicting in-memory header entries", async () => {
    const { store, noticeId, body } = await storeWithNotice();
    const seen: Sent[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { record(seen, input, init); return new Response(null, { status: 204 }); });
    // Configuration refuses these entries; this separately tests the sender's required merge order.
    expect(await sender(store, credential({ [HEADER_NAME]: HEADER_VALUE, "content-type": "text/plain", "user-agent": "wrong-agent",
      "idempotency-key": "wrong-id", "x-omega-signature": "wrong-signature" })).flush(1_000)).toBe(0);
    expect(seen).toHaveLength(1);
    const headers = seen[0]!.headers;
    expect(headers.get("content-type")).toBe("application/json");
    expect(headers.get("user-agent")).toBe(RUN_EVENTS_USER_AGENT);
    expect(headers.get("idempotency-key")).toBe(noticeId);
    expect(headers.get("x-omega-signature")).toBe(`sha256=${createHmac("sha256", SIGNING_KEY).update(body, "utf8").digest("hex")}`);
    expect(headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
  });

  it("retries with the same static headers idempotency key body and body-only signature", async () => {
    const { store, noticeId, body } = await storeWithNotice();
    const seen: Sent[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
      record(seen, input, init);
      return new Response(null, { status: seen.length === 1 ? 500 : 204 });
    });
    expect(await sender(store, credential(), [], 5).flush(2_000)).toBe(0);
    expect(seen).toHaveLength(2);
    for (const sent of seen) {
      expect(sent.headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
      expect(sent.headers.get("idempotency-key")).toBe(noticeId);
      expect(sent.headers.get("x-omega-signature")).toBe(`sha256=${createHmac("sha256", SIGNING_KEY).update(body, "utf8").digest("hex")}`);
      expect(sent.body).toBe(body);
      expect(sent.url).toBe(WEBHOOK);
    }
    expect(Array.from(seen[0]!.headers.entries())).toEqual(Array.from(seen[1]!.headers.entries()));
    expect(store.notices.get(noticeId)).toMatchObject({ state: "sent", tries: 2, lastStatus: 204 });
  });

  it("rejects an origin-refused persisted destination before adding headers or making any request", async () => {
    const { store, noticeId } = await storeWithNotice();
    let reads = 0;
    const headers = { get [HEADER_NAME]() { reads++; return HEADER_VALUE; } };
    const auth: HeaderCredential = { url: "", keyId: "", secret: SIGNING_KEY, directOrigins: ["https://other.example.com"], directHeaders: headers };
    const allows = vi.spyOn(store.notices, "allowsWebhook");
    const transport = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", transport);
    const lines: string[] = [];
    expect(await sender(store, auth, lines).flush(1_000)).toBe(0);
    expect(allows).toHaveBeenCalledWith(WEBHOOK, auth.directOrigins);
    expect(transport).not.toHaveBeenCalled();
    expect(reads).toBe(0);
    expect(store.notices.get(noticeId)).toMatchObject({ state: "rejected", lastCode: "callback_destination_refused" });
    expectPrivate(JSON.stringify({ rows: store.notices.forRun("run_headers"), lines }));
  });

  it("never sends direct headers in central mode even if they are present in memory", async () => {
    const { store, noticeId } = await storeWithNotice(false);
    const seen: Sent[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { record(seen, input, init); return new Response("{}", { status: 202 }); });
    const auth: HeaderCredential = { url: "https://relay.example.com/events", keyId: "central-id", secret: "central-secret",
      directHeaders: { [HEADER_NAME]: HEADER_VALUE, "x-api-key": "wrong-central-id", "x-secret-key": "wrong-central-secret" } };
    expect(await sender(store, auth).flush(1_000)).toBe(0);
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(auth.url);
    expect(seen[0]!.headers.has(HEADER_NAME)).toBe(false);
    expect(seen[0]!.headers.get("x-api-key")).toBe("central-id");
    expect(seen[0]!.headers.get("x-secret-key")).toBe("central-secret");
    expect(seen[0]!.headers.has("x-omega-signature")).toBe(false);
    expectPrivate(JSON.stringify(Array.from(seen[0]!.headers.entries())));
    expect(store.notices.get(noticeId)?.state).toBe("sent");
  });

  it("keeps the original direct wire headers when no static headers are configured", async () => {
    const { store, noticeId, body } = await storeWithNotice();
    const seen: Sent[] = [];
    vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => { record(seen, input, init); return new Response(null, { status: 204 }); });
    expect(await sender(store, { url: "", keyId: "", secret: SIGNING_KEY, directOrigins: [ORIGIN] }).flush(1_000)).toBe(0);
    expect(seen).toHaveLength(1);
    expect(Object.fromEntries(seen[0]!.headers.entries())).toEqual({
      "content-type": "application/json", "user-agent": RUN_EVENTS_USER_AGENT, "idempotency-key": noticeId,
      "x-omega-signature": `sha256=${createHmac("sha256", SIGNING_KEY).update(body, "utf8").digest("hex")}`
    });
  });

  for (const failure of ["network error", "HTTP 500", "HTTP 400", "timeout"] as const) {
    it(`keeps header values out of logs errors and notice rows after ${failure}`, async () => {
      const { store, noticeId } = await storeWithNotice();
      const seen: Sent[] = [];
      const lines: string[] = [];
      captureLogs(lines);
      vi.stubGlobal("fetch", async (input: Parameters<typeof fetch>[0], init?: RequestInit) => {
        record(seen, input, init);
        if (failure === "network error") throw new Error(`${HEADER_NAME}=${HEADER_VALUE}`);
        if (failure === "timeout") return new Promise<Response>((_resolve, reject) => {
          const abort = () => reject(new Error(`${HEADER_NAME}=${HEADER_VALUE}`));
          if (init?.signal?.aborted) abort(); else init?.signal?.addEventListener("abort", abort, { once: true });
        });
        return new Response(JSON.stringify({ error: { code: HEADER_VALUE, message: `${HEADER_NAME}=${HEADER_VALUE}` } }),
          { status: failure === "HTTP 500" ? 500 : 400 });
      });
      let thrown: unknown;
      let pending: number | undefined;
      try { pending = await sender(store, credential(), lines).flush(120); } catch (error) { thrown = error; }
      const row = store.notices.get(noticeId);
      const shown = JSON.stringify({ lines, rows: store.notices.forRun("run_headers"), error: diagnostic(thrown) });
      expectPrivate(shown);
      expect(shown).not.toContain(HEADER_NAME);
      expect(thrown).toBeUndefined();
      expect(pending).toBe(failure === "HTTP 400" ? 0 : 1);
      expect(row).toMatchObject({ state: failure === "HTTP 400" ? "rejected" : "pending", tries: 1,
        lastCode: failure === "HTTP 500" ? "http_500" : failure === "HTTP 400" ? "http_400" : "no_answer" });
      expect(seen).toHaveLength(1);
      // Positive receipt makes the privacy assertion non-vacuous on the pre-feature base.
      expect(seen[0]!.headers.get(HEADER_NAME)).toBe(HEADER_VALUE);
    });
  }
});

describe("static callback headers documentation", () => {
  it("documents the file shape limits reserved names direct-only consumption and LangSmith difference", () => {
    const text = readFileSync(new URL("../../../../../docs/public-docs/deploy/run-webhooks.md", import.meta.url), "utf8");
    const section = text.match(/^#{2,3} Static headers[^\n]*\n([\s\S]*?)(?=^#{1,3} |$(?![\s\S]))/mi)?.[1];
    expect(section).toBeDefined();
    expect(section).toContain(HEADERS_ENV);
    expect(section).toMatch(/JSON/i);
    expect(section).toMatch(/object/i);
    expect(section).toMatch(/string/i);
    expect(section).toMatch(/ASCII/i);
    expect(section).toMatch(/32/);
    expect(section).toMatch(/64/);
    expect(section).toMatch(/4,?096|4\s*KiB/i);
    expect(section).toMatch(/16,?384|16\s*KiB/i);
    expect(section).toMatch(/direct/i);
    expect(section).toMatch(/remov|unlink/i);
    expect(section).toMatch(/one.shot|once/i);
    for (const name of [...RESERVED, "x-omega-"]) expect(section?.toLowerCase()).toContain(name);
    expect(section).toMatch(/LangSmith/i);
    expect(section).toMatch(/env.*template|template.*env/i);
  });
});
