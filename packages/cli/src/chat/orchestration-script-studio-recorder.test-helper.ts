/**
 * Test support for the Studio recorder of chat orchestration-script runs: a fake Studio that captures every request
 * the recorder sends, a recorder loader (lazy, so a missing module fails each test by name), a tool builder that
 * passes the recorder as `studioRecorder`, and privacy and timestamp checks over the captured bodies. No model or
 * provider is called and nothing leaves the process.
 */
import { InMemoryOmegaDurableTaskJournalStore, type JsonValue, type ToolDefinition, type ToolExecutionContext } from "@omega/core";
import { expect } from "vitest";
import type { OrchestrationLaneLauncher } from "./orchestration-script-lanes.js";
import { RUN_A, TEST_ROSTER, waitUntil } from "./orchestration-script.test-helper.js";

export const SERVER = "http://127.0.0.1:4555";
export const TOKEN = "fixture-runs-token-Zq8xV2mN7pL4kR9tW3yB";
export const TOKEN_FILE = "/fixture/omega/runs.token";
export const RECORDING_ENV: Readonly<Record<string, string>> = { OMEGA_RUNS_SERVER: SERVER, OMEGA_RUNS_TOKEN_FILE: TOKEN_FILE };
export const OSR_ID = /^osr-[a-z2-7]{16}$/u;
export const ISO_INSTANT = /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(\.\d+)?(Z|[+-]\d{2}:\d{2})$/u;
export const CODE = /^[a-z0-9_.-]{1,64}$/u;
/** Words public text in this change avoids (CONTRACT.md ground rules). */
export const BANNED_WORDS = /\b(now|never|until|yet|always|hosted|unchanged|remains|fixed|no longer)\b/iu;

/** The recorder's clock: starts here and moves one second per read. Every stamp in a body must fall in the window. */
export const CLOCK_START = Date.parse("2026-11-29T10:00:00.000Z");
const CLOCK_WINDOW_MS = 60 * 60 * 1000;

export interface CapturedRequest {
  readonly method: string;
  readonly url: string;
  readonly headers: Headers;
  /** The raw body text, or undefined when the request had none. */
  body: string | undefined;
  /** The body parsed as JSON (undefined when absent or not JSON). */
  json: Record<string, unknown> | undefined;
}

export type FakeStudioMode =
  | { readonly kind: "ok" }
  | { readonly kind: "status"; readonly status: number }
  | { readonly kind: "reject" }
  | { readonly kind: "hang" };

export interface FakeStudio {
  readonly fetch: (input: string | URL | Request, init?: RequestInit) => Promise<Response>;
  readonly requests: CapturedRequest[];
}

/** A fake Studio server: answers PUT /script-runs/{id} with 200 and POST /events with 201, or as `mode` says. */
export function fakeStudio(mode: FakeStudioMode = { kind: "ok" }): FakeStudio {
  const requests: CapturedRequest[] = [];
  let seq = 0;
  const fetch = async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const request = input instanceof Request ? input : undefined;
    const url = request !== undefined ? request.url : String(input);
    const method = (init?.method ?? request?.method ?? "GET").toUpperCase();
    const headers = new Headers(request?.headers);
    new Headers(init?.headers).forEach((value, key) => headers.set(key, value));
    const captured: CapturedRequest = { method, url, headers, body: undefined, json: undefined };
    // Push before any await so the capture keeps the order in which the recorder sent the requests.
    requests.push(captured);
    if (init?.body !== undefined && init.body !== null) captured.body = typeof init.body === "string" ? init.body : await new Response(init.body).text();
    else if (request !== undefined && request.body !== null) captured.body = await request.clone().text();
    if (captured.body !== undefined) {
      try {
        const parsed = JSON.parse(captured.body) as unknown;
        if (parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)) captured.json = parsed as Record<string, unknown>;
      } catch {
        // A body that is not JSON stays raw; the privacy checks read the raw text.
      }
    }
    if (mode.kind === "reject") throw new TypeError("fetch failed: connect ECONNREFUSED 127.0.0.1:4555");
    if (mode.kind === "hang") {
      return await new Promise<Response>((_resolve, reject) => {
        const signal = init?.signal ?? request?.signal;
        signal?.addEventListener("abort", () => reject(signal.reason ?? new Error("aborted")), { once: true });
      });
    }
    if (mode.kind === "status") {
      return new Response(JSON.stringify({ error: { code: mode.status === 401 ? "unauthorized" : "forbidden", message: "refused" } }), {
        status: mode.status, headers: { "content-type": "application/json" }
      });
    }
    const runId = /\/studio\/v1\/script-runs\/([^/?]+)/u.exec(url)?.[1] ?? "";
    const stamp = new Date(CLOCK_START).toISOString();
    if (method === "PUT") {
      const body: Record<string, unknown> = Object.assign(Object.create(null), captured.json ?? {});
      return Response.json({
        runId, kind: "orchestration-script", threadId: body.threadId ?? null, sessionId: body.sessionId ?? null,
        status: body.status, startedAt: body.startedAt, endedAt: body.endedAt ?? null, title: body.title,
        createdAt: stamp, updatedAt: stamp
      }, { status: 200 });
    }
    seq += 1;
    return Response.json({ ...(captured.json ?? {}), seq, recordedAt: stamp }, { status: 201 });
  };
  return { fetch, requests };
}

export interface RecorderHarness {
  /** The factory's return value, passed to the tool and the gate as it is (null when recording is off). */
  readonly recorder: unknown;
  readonly studio: FakeStudio;
  readonly notices: string[];
  readonly reads: string[];
}

export const loadRecorderModule = () => import("./orchestration-script-studio-recorder.js");

/** Builds the recorder with a fake Studio, a captured notice sink, a token file reader and a stepping clock. */
export async function makeRecorder(options: {
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly studio?: FakeStudio;
  readonly token?: string;
} = {}): Promise<RecorderHarness> {
  const { createOrchestrationScriptStudioRecorder } = await loadRecorderModule();
  const studio = options.studio ?? fakeStudio();
  const notices: string[] = [];
  const reads: string[] = [];
  let clock = CLOCK_START;
  const recorder = createOrchestrationScriptStudioRecorder({
    env: options.env ?? RECORDING_ENV,
    fetch: studio.fetch,
    notice: (line: string) => { notices.push(line); },
    now: () => (clock += 1_000),
    readFile: (file: string) => {
      reads.push(file);
      if (file !== TOKEN_FILE) throw new Error(`ENOENT: ${file}`);
      return `${(Object.hasOwn(options, "token") ? options.token : undefined) ?? TOKEN}\n`;
    }
  });
  return { recorder, studio, notices, reads };
}

export const CHAT_CONTEXT = { sessionId: "chat-recorder-fixture", userId: "fixture-operator" } as const;

export const toolContext = (toolCallId: string, signal?: AbortSignal): ToolExecutionContext =>
  ({ toolCallId, signal, ...CHAT_CONTEXT }) as ToolExecutionContext;

/**
 * The orchestration-script tool on the inline host with in-memory journals and runId RUN_A. `studioRecorder` is set
 * only when the key is present in `options`, so a baseline run is built with no such option at all.
 */
export async function buildRecordingTool(options: {
  readonly launcher: OrchestrationLaneLauncher;
  readonly studioRecorder?: unknown;
  readonly permissionMode?: "default" | "full-access";
}): Promise<ToolDefinition> {
  const [{ createOrchestrationScriptTool }, { createInlineInterpreterHost }] = await Promise.all([
    import("./orchestration-script-tool.js"),
    import("./orchestration-script-inline-host.test-helper.js")
  ]);
  const journals = new Map<string, InMemoryOmegaDurableTaskJournalStore>();
  const toolOptions = {
    ...(options.permissionMode !== undefined ? { permissionMode: () => options.permissionMode! } : {}),
    getLauncher: () => options.launcher,
    getSubagents: () => TEST_ROSTER,
    openJournal: (runId: string) => {
      const journal = journals.get(runId) ?? new InMemoryOmegaDurableTaskJournalStore();
      journals.set(runId, journal);
      return journal;
    },
    host: createInlineInterpreterHost(),
    env: {},
    newRunId: () => RUN_A,
    ...(Object.hasOwn(options, "studioRecorder") ? { studioRecorder: options.studioRecorder } : {})
  };
  return createOrchestrationScriptTool(toolOptions as Parameters<typeof createOrchestrationScriptTool>[0]);
}

/** Waits for `count` captured requests, then a short quiet period, and returns them. */
export async function settledRequests(studio: FakeStudio, count: number): Promise<CapturedRequest[]> {
  await waitUntil(() => studio.requests.length >= count, 3_000);
  await quiet();
  await Promise.resolve();
  return studio.requests;
}

/** Lets fire-and-forget requests that are still queued reach the fake server. */
export async function quiet(ms = 60): Promise<void> {
  await new Promise((resolve) => setTimeout(resolve, ms));
}

export const runUrl = (runId: string, server = SERVER): string => `${server}/studio/v1/script-runs/${runId}`;
export const eventsUrl = (runId: string, server = SERVER): string => `${runUrl(runId, server)}/events`;

/** Every key of a run record body is one of the record's declared fields (the server refuses unknown keys). */
export const RECORD_KEYS = ["kind", "threadId", "sessionId", "status", "startedAt", "endedAt", "title"];

export function expectRecordShape(body: Record<string, unknown> | undefined): Record<string, unknown> {
  expect(body).toBeDefined();
  for (const key of Object.keys(body!)) expect(RECORD_KEYS).toContain(key);
  expect(body!.kind).toBe("orchestration-script");
  expect(body!.threadId ?? null).toBeNull();
  expect(typeof body!.title).toBe("string");
  return body!;
}

/** Every ISO stamp in the captured bodies came from the recorder's clock. */
export function expectStampsFromClock(requests: readonly CapturedRequest[]): void {
  for (const request of requests) {
    for (const key of ["startedAt", "endedAt", "at"] as const) {
      const value = request.json?.[key];
      if (value === undefined || value === null) continue;
      expect(value).toMatch(ISO_INSTANT);
      const ms = Date.parse(String(value));
      expect(ms).toBeGreaterThanOrEqual(CLOCK_START);
      expect(ms).toBeLessThanOrEqual(CLOCK_START + CLOCK_WINDOW_MS);
    }
  }
}

/**
 * No captured body (or URL) carries the script, a script line other than the title comment, the args, the token or
 * any of `markers` (lane outputs, logs, the result, error text). Lines shorter than 10 characters (`}`, `return x;`)
 * are skipped because such fragments can occur in JSON by chance.
 */
export function expectNothingPrivate(requests: readonly CapturedRequest[], input: {
  readonly script: string;
  readonly args?: JsonValue;
  readonly markers?: readonly string[];
}): void {
  const lines = input.script.split("\n");
  const titleIndex = lines.findIndex((line) => line.trim().length > 0);
  const forbidden = [
    input.script,
    TOKEN,
    ...lines.filter((_line, index) => index !== titleIndex).map((line) => line.trim()).filter((line) => line.length >= 10),
    ...(input.args !== undefined && input.args !== null ? [JSON.stringify(input.args)] : []),
    ...(input.markers ?? [])
  ];
  for (const request of requests) {
    const text = `${request.url}\n${request.body ?? ""}`;
    for (const needle of forbidden) expect(text, `a ${request.method} ${request.url} request carries private text`).not.toContain(needle);
    // JSON-escaped spellings of the same text.
    for (const needle of forbidden) expect(text).not.toContain(JSON.stringify(needle).slice(1, -1));
  }
}

/** The authorization header carries the token read from the file (trimmed), and no other request field does. */
export function expectBearer(requests: readonly CapturedRequest[]): void {
  for (const request of requests) expect(request.headers.get("authorization")).toBe(`Bearer ${TOKEN}`);
}
