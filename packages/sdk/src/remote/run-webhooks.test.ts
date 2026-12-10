// Run webhooks on the remote client: a run request may name where the run's result is sent (`webhook`: a webhook
// endpoint id or an https address) and what travels with the run's events (`webhookContext`). The client sends both
// exactly as the caller wrote them, null included, on `runs.create`, `runs.wait` and `runs.stream`, and changes nothing
// in the caller's request. A run's view never shows either value: its policy reports `webhook: true`, the run's
// notices (`runEvents`) and why a server holds them (`runEventsHeld`), and the client passes that view back as it is.
// No server runs: a fake fetch records each request body as it was sent and answers it. The type-level assertions
// (`expectTypeOf`) hold only under the type checker.
import { describe, expect, expectTypeOf, it } from "vitest";
import { connect } from "./index.js";
import type { RemoteRun, RemoteRunEvent, RemoteRunPolicyView, RemoteRunRequest } from "./index.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";
const SSE = { status: 200, headers: { "content-type": "text/event-stream" } };
/** A webhook endpoint id: `whep_` and 26 Crockford base32 characters. */
const ENDPOINT = "whep_01HZY3J8K9M2N4P6Q8R0S1T2V3";

interface Sent {
  readonly method: string;
  readonly path: string;
  /** The body exactly as the client sent it. */
  readonly body: string | undefined;
  readonly prefer: string | null;
}

/** A fake agent server: it records each request, with its body as sent, and answers it with `answer`. */
function server(answer: (sent: Sent) => Response) {
  const sent: Sent[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const request: Sent = {
      method: init?.method ?? "GET",
      path: String(input).slice(BASE.length),
      body: typeof init?.body === "string" ? init.body : undefined,
      prefer: new Headers(init?.headers).get("prefer")
    };
    sent.push(request);
    return answer(request);
  };
  return { sent, fetch };
}

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

/** Notices a server that sends run events queued for the run's attempts, oldest first. */
const SENT_EVENTS: readonly RemoteRunEvent[] = [
  { noticeId: "ntc_1", attempt: 1, event: "run.waiting", state: "sent", code: null, webhookStatus: "targeted" },
  { noticeId: "ntc_2", attempt: 1, event: "run.completed", state: "sent", code: null, webhookStatus: "targeted" }
];

/** The policy of a run that names a webhook, on a server that sends its notices. */
const POLICY: RemoteRunPolicyView = {
  multitaskStrategy: null, onDisconnect: "continue", afterSeconds: null, durability: "sync", startAfter: null, rerunOf: null,
  webhook: true, runEvents: SENT_EVENTS
};

/** The policy of a run on a server that has a run events address but no credential it can use: it holds the notices. */
const HELD_POLICY: RemoteRunPolicyView = {
  multitaskStrategy: "enqueue", onDisconnect: "cancel", afterSeconds: 30, durability: "exit", startAfter: "2026-11-16T10:00:30.000Z",
  rerunOf: null, webhook: true,
  runEvents: [{ noticeId: "ntc_3", attempt: 1, event: "run.failed", state: "pending", code: null, webhookStatus: null }],
  runEventsHeld: "This server has a run events address but no key it can use. Set the key, and the held notices are sent."
};

/** A run's view: never the webhook or its context, only what its policy reports. */
const view = (status: string, policy: RemoteRunPolicyView) => ({
  id: "r1", workflowId: "support", traceId: "trace_1", status, createdAt: "2026-11-16T10:00:00.000Z",
  updatedAt: "2026-11-16T10:00:01.000Z", startedAt: "2026-11-16T10:00:00.000Z",
  endedAt: status === "running" || status === "queued" ? null : "2026-11-16T10:00:01.000Z",
  output: status === "succeeded" ? { answer: "done" } : null, supersteps: 1, steps: [], checkpoints: [],
  threadId: null, entryId: "support", policy
});

/** Run requests that name a webhook by address or by endpoint id, with a context, or with nulls that name nothing. */
const REQUESTS: Array<[string, RemoteRunRequest]> = [
  ["an https address with a context", {
    input: "x", webhook: "https://hooks.example/runs?team=a",
    webhookContext: { ticket: "T-1", attempt: 1, ratio: 0.5, urgent: true, note: null }
  }],
  ["a webhook endpoint id with a null context", { entry: "support", input: { question: "q" }, webhook: ENDPOINT, webhookContext: null }],
  ["a null webhook with a context", { input: "x", webhook: null, webhookContext: { ticket: "T-2" } }],
  ["nulls for both", { input: "x", webhook: null, webhookContext: null }],
  ["a webhook beside the run policy", {
    input: "x", multitaskStrategy: "enqueue", afterSeconds: 5, durability: "exit", webhook: ENDPOINT, webhookContext: { batch: 7 }
  }]
];

describe("run webhooks: the request reaches the wire as written", () => {
  it.each(REQUESTS)("create sends %s byte for byte, stateless or on a thread", async (_label, request) => {
    const before = JSON.stringify(request);
    const { sent, fetch } = server(() => json(202, view("running", POLICY)));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.runs.create(request);
    await client.runs.create(request, { threadId: "t1", idempotencyKey: "run-key-1" });
    expect(sent.map((call) => [call.method, call.path, call.prefer, call.body])).toEqual([
      ["POST", "/studio/v1/runs", "respond-async", before],
      ["POST", "/studio/v1/threads/t1/runs", "respond-async", before]
    ]);
    expect(JSON.stringify(request)).toBe(before);
  });

  it.each(REQUESTS)("wait sends %s byte for byte, and its join sends no body", async (_label, request) => {
    const before = JSON.stringify(request);
    const { sent, fetch } = server((call) =>
      call.path.endsWith("/join") ? json(200, view("succeeded", POLICY)) : json(200, view("queued", POLICY)));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.runs.wait(request)).toEqual(view("succeeded", POLICY));
    expect(sent.map((call) => [call.method, call.path, call.prefer, call.body])).toEqual([
      ["POST", "/studio/v1/runs", "respond-early", before],
      ["GET", "/studio/v1/runs/r1/join", "respond-early", undefined]
    ]);
    expect(JSON.stringify(request)).toBe(before);
  });

  it.each(REQUESTS)("stream sends %s byte for byte, then reads the run's stream", async (_label, request) => {
    const before = JSON.stringify(request);
    const { sent, fetch } = server((call) => call.method === "POST"
      ? json(202, view("running", POLICY))
      : new Response("event: studio.end\ndata: {\"kind\":\"studio.end\",\"runId\":\"r1\",\"status\":\"succeeded\"}\n\n", SSE));
    const client = connect(BASE, { token: TOKEN, fetch });
    const stream = await client.runs.stream(request, { threadId: "t1", streamMode: "values" });
    expect(stream.run).toEqual(view("running", POLICY));
    const events: string[] = [];
    for await (const part of stream) events.push(part.event);
    expect(events).toEqual(["studio.end"]);
    expect(sent.map((call) => [call.method, call.path, call.prefer, call.body])).toEqual([
      ["POST", "/studio/v1/threads/t1/runs", "respond-async", before],
      ["GET", "/studio/v1/runs/r1/stream?streamMode=values", null, undefined]
    ]);
    expect(JSON.stringify(request)).toBe(before);
  });

  it("a null webhook and a null context stay on the wire as nulls, not dropped", async () => {
    const { sent, fetch } = server(() => json(202, view("running", POLICY)));
    const client = connect(BASE, { token: TOKEN, fetch });
    await client.runs.create({ input: "x", webhook: null, webhookContext: null });
    expect(sent[0]!.body).toBe("{\"input\":\"x\",\"webhook\":null,\"webhookContext\":null}");
  });
});

describe("run webhooks: the run's view passes back as the server sent it", () => {
  it("get, join, create and wait return the policy's webhook, run events and held reason unchanged", async () => {
    const held = view("failed", HELD_POLICY);
    const { fetch } = server(() => json(200, held));
    const client = connect(BASE, { token: TOKEN, fetch });
    expect(await client.runs.get("r1")).toEqual(held);
    expect(await client.runs.join("r1")).toEqual(held);
    expect(await client.runs.create({ input: "x", webhook: ENDPOINT })).toEqual(held);
    expect(await client.runs.wait({ input: "x", webhook: ENDPOINT })).toEqual(held);
  });

  it("types the request's webhook fields and the view's policy", () => {
    expectTypeOf<Exclude<RemoteRunRequest["webhook"], undefined>>().toEqualTypeOf<string | null>();
    expectTypeOf<Exclude<RemoteRunRequest["webhookContext"], undefined>>()
      .toEqualTypeOf<Readonly<Record<string, string | number | boolean | null>> | null>();
    expectTypeOf<Exclude<RemoteRun["policy"], undefined>>().toEqualTypeOf<RemoteRunPolicyView>();
    expectTypeOf<Exclude<RemoteRunPolicyView["webhook"], undefined>>().toEqualTypeOf<true>();
    expectTypeOf<Exclude<RemoteRunPolicyView["runEvents"], undefined>>().toEqualTypeOf<readonly RemoteRunEvent[]>();
    expectTypeOf<Exclude<RemoteRunPolicyView["runEventsHeld"], undefined>>().toEqualTypeOf<string>();
    expectTypeOf<RemoteRunEvent["event"]>().toEqualTypeOf<"run.completed" | "run.failed" | "run.waiting">();
    expectTypeOf<RemoteRunEvent["state"]>().toEqualTypeOf<"pending" | "sent" | "rejected" | "expired">();
  });
});
