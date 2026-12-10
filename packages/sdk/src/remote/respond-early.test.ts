// A start that waits for its run asks the server for an early head (`Prefer: respond-early`): the server answers 200 as
// soon as the run has its id, and the body is the run as it ended, or the error document `{ status, error }` when the
// run cannot be answered after the head. The client raises the same RemoteAgentError for that document as for the
// status it stands for, so a caller sees no difference. A background start asks for respond-async, as before.
// Protocol simulation only: a fake fetch, no server and no model.
import { describe, expect, it } from "vitest";
import { connect } from "./client.js";
import { RemoteAgentError } from "./errors.js";

const BASE = "https://agents.example.test";
const TOKEN = "respond-early-token-0123456789";
const RUN = { id: "r1", status: "succeeded", threadId: "t1", entryId: "echo", output: "done" };
const json = (status: number, value: unknown, headers: Record<string, string> = {}) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json", ...headers } });

function server(answer: (method: string, path: string, headers: Headers) => Response) {
  const calls: Array<{ method: string; path: string; prefer: string | null }> = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const path = input.slice(BASE.length);
    const headers = new Headers(init?.headers);
    calls.push({ method: init?.method ?? "GET", path, prefer: headers.get("prefer") });
    return answer(init?.method ?? "GET", path, headers);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function failure(work: () => Promise<unknown>): Promise<RemoteAgentError> {
  let thrown: unknown;
  try { await work(); } catch (error) { thrown = error; }
  expect(thrown).toBeInstanceOf(RemoteAgentError);
  return thrown as RemoteAgentError;
}

const FAILURES = [
  { status: 503, error: { code: "worker_exited", message: "The worker stopped; the run is interrupted.", details: { pid: 7, reason: "close" } } },
  { status: 500, error: { code: "run_failed", message: "disk full" } }
];

type Client = ReturnType<typeof server>["client"];
const STARTS: Array<[string, (client: Client) => Promise<unknown>]> = [
  ["runs.wait", (client) => client.runs.wait({ input: "hi" })],
  ["runs.wait on a thread", (client) => client.runs.wait({ input: "hi" }, { threadId: "t1" })],
  ["runs.rerun", (client) => client.runs.rerun("r0")],
  ["threads.chat.send", (client) => client.threads.chat.send("t1", "hi")],
  ["threads.chat.edit", (client) => client.threads.chat.edit("t1", "turn1", "hi")],
  ["threads.chat.retry", (client) => client.threads.chat.retry("t1", "r0")]
];

describe("the respond-early opt-in", () => {
  it("each start that waits for its run sends Prefer: respond-early", async () => {
    for (const [label, start] of STARTS) {
      const { calls, client } = server(() => json(200, RUN));
      await start(client);
      expect([label, calls[0]!.method, calls[0]!.prefer]).toEqual([label, "POST", "respond-early"]);
    }
  });

  it("a background start still sends respond-async, a join sends respond-early, and a plain cancel sends no Prefer", async () => {
    const { calls, client } = server((method) => json(method === "POST" ? 202 : 200, { ...RUN, status: "running" }));
    await client.runs.create({ input: "hi" });
    await client.runs.rerun("r0", {}, { background: true });
    await client.threads.chat.send("t1", "hi", { background: true });
    await client.runs.join("r1");
    await client.runs.cancel("r1");
    expect(calls.map((call) => call.prefer)).toEqual(["respond-async", "respond-async", "respond-async", "respond-early", null]);
  });

  it("the join of a cancel that waits sends respond-early too", async () => {
    const { calls, client } = server(() => json(200, RUN));
    await client.runs.cancel("r1", "interrupt", { wait: true });
    expect(calls.map((call) => [call.method, call.path.endsWith("/join"), call.prefer]).filter(([, join]) => join)).toEqual([["GET", true, "respond-early"]]);
  });

  it("a join whose 200 body is the failure document raises the error the status stands for", async () => {
    for (const document of FAILURES) {
      const direct = await failure(() => server(() => json(document.status, { error: document.error })).client.runs.join("r1"));
      const early = await failure(() => server(() => json(200, document)).client.runs.join("r1"));
      expect([early.status, early.code, early.message, early.details]).toEqual([direct.status, direct.code, direct.message, direct.details]);
      expect(early.status).toBe(document.status);
    }
  });

  it("a 200 whose body is the error document raises the same RemoteAgentError as the status it stands for", async () => {
    for (const document of FAILURES) {
      for (const [label, start] of STARTS) {
        const direct = await failure(() => start(server(() => json(document.status, { error: document.error })).client));
        const early = await failure(() => start(server(() => json(200, document, { "content-location": "/studio/v1/runs/r1" })).client));
        expect([label, early.status, early.code, early.message, early.details]).toEqual([label, direct.status, direct.code, direct.message, direct.details]);
        expect(early.status).toBe(document.status);
      }
    }
  });

  it("a run view under the 200 is the run, also a failed one", async () => {
    const failed = { ...RUN, status: "failed" };
    const { client } = server(() => json(200, failed, { "content-location": "/studio/v1/runs/r1" }));
    expect(await client.runs.wait({ input: "hi" }, { threadId: "t1" })).toEqual(failed);
  });

  it("onRunCreated is called from the head, and a failure document after it still raises", async () => {
    const { client } = server(() => json(200, FAILURES[0], { "content-location": "/studio/v1/runs/r1", "studio-thread-id": "t1" }));
    const created: unknown[] = [];
    const error = await failure(() => client.runs.wait({ input: "hi" }, { threadId: "t1", onRunCreated: (params) => { created.push(params); } }));
    expect(created).toEqual([{ run_id: "r1", thread_id: "t1" }]);
    expect([error.status, error.code]).toEqual([503, "worker_exited"]);
  });

  it("a request that did not ask for an early head reads an error-shaped 200 as data", async () => {
    const { client } = server(() => json(200, FAILURES[1]));
    expect(await client.request("GET", "/studio/v1/runs/r1")).toEqual(FAILURES[1]);
  });
});
