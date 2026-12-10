// LangGraph's cancel wait option uses the run id alone: the existing cancel POST, then one join GET.
// A recording fetch pins ordering, unchanged default calls, passthrough answers and terminal refusals.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError, type RemoteAgentClient } from "./index.js";

const BASE = "https://agent.example/team";
const TOKEN = "test-token";
const RUN_ID = "r 1/a?#";
const PATH = "/studio/v1/runs/r%201%2Fa%3F%23";
const CANCELLED = { id: "server-id", status: "cancelled", output: { kept: true }, extra: { checkpoint: "c1" } };
const JOINED = { id: RUN_ID, status: "interrupted", output: { stopped: true }, extra: { checkpoint: "c2" } };

// Structurally compatible with the old signal-only options so these tests compile before wait is implemented.
type CancelOptions = NonNullable<Parameters<RemoteAgentClient["runs"]["cancel"]>[2]> & { readonly wait?: boolean };
type Action = Parameters<RemoteAgentClient["runs"]["cancel"]>[1];
interface Call {
  readonly url: string;
  readonly method: string;
  readonly headers: Headers;
  readonly body: unknown;
  readonly init: RequestInit | undefined;
}

function recorder(answer: (call: Call, index: number) => Response | Promise<Response>) {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const call: Call = {
      url: String(input), method: init?.method ?? "GET", headers: new Headers(init?.headers),
      body: typeof init?.body === "string" ? JSON.parse(init.body) as unknown : undefined, init
    };
    calls.push(call);
    return answer(call, calls.length - 1);
  };
  return { calls, fetch };
}
const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

/** A blocking call sends the caller's signal joined with the connect bound: the same signal, or one that is not aborted unless the caller's is. */
function joinsCaller(sent: AbortSignal | null | undefined, caller: AbortSignal | undefined): void {
  if (sent === caller) return;
  expect(sent).toBeInstanceOf(AbortSignal);
  expect(sent?.aborted).toBe(caller?.aborted ?? false);
}

function expectRequest(call: Call, method: "POST" | "GET", suffix: string, signal?: AbortSignal): void {
  expect([call.method, call.url, call.body]).toEqual([method, BASE + PATH + suffix, method === "POST" ? {} : undefined]);
  expect(Object.fromEntries(call.headers)).toEqual({
    accept: "application/json", authorization: `Bearer ${TOKEN}`,
    ...(method === "POST" ? { "content-type": "application/json" } : { prefer: "respond-early" })
  });
  expect(call.init?.credentials).toBe("omit");
  expect(call.init?.redirect).toBe("manual");
  joinsCaller(call.init?.signal, signal);
}

const actions: Array<[string, Action, string]> = [
  ["default interrupt", undefined, "/cancel"],
  ["explicit interrupt", "interrupt", "/cancel"],
  ["rollback", "rollback", "/cancel?action=rollback"]
];

describe("runs.cancel wait", () => {
  it("keeps existing calls unchanged; wait false is one cancel request that asks the server to answer at once (?wait=false)", async () => {
    const { calls, fetch } = recorder(() => json(200, CANCELLED));
    const runs = connect(BASE, { token: TOKEN, fetch }).runs;
    const signal = new AbortController().signal;
    const noWait: CancelOptions = { wait: false, signal };
    expect(await runs.cancel(RUN_ID)).toEqual(CANCELLED);
    expect(await runs.cancel(RUN_ID, "interrupt")).toEqual(CANCELLED);
    expect(await runs.cancel(RUN_ID, "rollback")).toEqual(CANCELLED);
    expect(await runs.cancel(RUN_ID, undefined, {})).toEqual(CANCELLED);
    expect(await runs.cancel(RUN_ID, undefined, { signal })).toEqual(CANCELLED);
    expect(await runs.cancel(RUN_ID, undefined, noWait)).toEqual(CANCELLED);
    expect(await runs.cancel(RUN_ID, "rollback", noWait)).toEqual(CANCELLED);
    expect(calls).toHaveLength(7);
    for (let i = 0; i < calls.length; i += 1) {
      const suffix = ["/cancel", "/cancel", "/cancel?action=rollback", "/cancel", "/cancel", "/cancel?wait=false", "/cancel?action=rollback&wait=false"][i]!;
      expectRequest(calls[i]!, "POST", suffix, i >= 4 ? signal : undefined);
    }
  });

  // A rollback deletes the run, so only interrupt cancels are joined (runs-cancel-rollback-wait.test.ts covers rollback).
  it.each(actions.filter(([, action]) => action !== "rollback"))("%s with wait true joins the requested id once and returns the whole joined response", async (_label, action, suffix) => {
    const signal = new AbortController().signal;
    const options: CancelOptions = { wait: true, signal };
    const { calls, fetch } = recorder((_call, index) => json(200, index === 0 ? CANCELLED : JOINED));
    const result = await connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, action, options);
    expect(result).toEqual(JOINED);
    expect(calls).toHaveLength(2);
    expectRequest(calls[0]!, "POST", suffix, signal);
    expectRequest(calls[1]!, "GET", "/join", signal);
  });

  it("does not join until the cancel response has succeeded", async () => {
    let finishCancel!: (value: Response) => void;
    const pending = new Promise<Response>((resolve) => { finishCancel = resolve; });
    const { calls, fetch } = recorder((_call, index) => index === 0 ? pending : json(200, JOINED));
    const options: CancelOptions = { wait: true };
    const result = connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, undefined, options);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "POST", "/cancel");
    finishCancel(json(200, CANCELLED));
    expect(await result).toEqual(JOINED);
    expect(calls).toHaveLength(2);
    expectRequest(calls[1]!, "GET", "/join");
  });

  it("refuses a non-boolean wait before any request", async () => {
    for (const wait of [null, 0, 1, NaN, Infinity, "true", "false", "", [], {}, new Boolean(true), TOKEN]) {
      const { calls, fetch } = recorder(() => json(200, CANCELLED));
      const options: CancelOptions = { wait: wait as boolean };
      const error = await refusal(connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, undefined, options));
      expect([error.status, error.code, error.details]).toEqual([null, "invalid_request", undefined]);
      expect(error.message).toContain("wait");
      expect(error.message).not.toContain(TOKEN);
      expect(calls).toHaveLength(0);
    }
  });

  it.each([400, 401, 403, 404, 409, 503])("keeps a cancel refusal's status %s, code and details without joining or retrying", async (status) => {
    const details = { runId: RUN_ID, reason: { stopped: true } };
    const { calls, fetch } = recorder(() => json(status, { error: { code: "cancel_refused", message: "Cannot cancel.", details } }));
    const options: CancelOptions = { wait: true };
    const error = await refusal(connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, undefined, options));
    expect([error.status, error.code, error.details]).toEqual([status, "cancel_refused", details]);
    expect(calls).toHaveLength(1);
    expectRequest(calls[0]!, "POST", "/cancel");
  });

  it.each([404, 503])("keeps a join refusal's status %s, code and details without returning the cancel answer or retrying", async (status) => {
    const details = { runId: RUN_ID };
    const { calls, fetch } = recorder((_call, index) => index === 0 ? json(200, CANCELLED) :
      json(status, { error: { code: "join_refused", message: "Cannot join.", details } }));
    const options: CancelOptions = { wait: true };
    const error = await refusal(connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, "interrupt", options));
    expect([error.status, error.code, error.details]).toEqual([status, "join_refused", details]);
    expect(calls).toHaveLength(2);
    expectRequest(calls[0]!, "POST", "/cancel");
    expectRequest(calls[1]!, "GET", "/join");
  });

  it.each([0, 1])("does not retry a non-JSON 503 at request %s", async (failedIndex) => {
    const { calls, fetch } = recorder((_call, index) => index === failedIndex ?
      new Response("<html>Service unavailable</html>", { status: 503 }) : json(200, CANCELLED));
    const options: CancelOptions = { wait: true };
    const error = await refusal(connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, undefined, options));
    expect([error.status, error.code]).toEqual([503, "http_503"]);
    expect(calls).toHaveLength(failedIndex + 1);
  });

  it.each([0, 1])("does not retry a network failure at request %s", async (failedIndex) => {
    const { calls, fetch } = recorder((_call, index) => {
      if (index === failedIndex) throw new TypeError("fetch failed");
      return json(200, CANCELLED);
    });
    const options: CancelOptions = { wait: true };
    const error = await refusal(connect(BASE, { token: TOKEN, fetch }).runs.cancel(RUN_ID, undefined, options));
    expect([error.status, error.code]).toEqual([null, "network_error"]);
    expect(calls).toHaveLength(failedIndex + 1);
  });
});
