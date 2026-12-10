// LangGraph's `durability: "async"` on a run and `checkpointDuring` on a cron, sent the way LangGraph sends them. The
// server takes "async": a LangGraph bridge entry saves checkpoints in the background, any other entry saves them as
// "sync". LangGraph pairs checkpoint_during=True with "async" and False with "exit". No server runs: a fake fetch
// records each request and answers it.
import { describe, expect, it } from "vitest";
import { connect, RemoteAgentError } from "./index.js";
import type { RemoteCronKeywords, RemoteLangGraphRunPayload } from "./types.js";

const BASE = "https://agent.example";
const TOKEN = "test-token";

interface Call { readonly method: string; readonly path: string; readonly body: Record<string, unknown> | undefined }

const json = (status: number, value: unknown) =>
  new Response(JSON.stringify(value), { status, headers: { "content-type": "application/json" } });

const RUN = {
  id: "r1", status: "succeeded", threadId: "t1", entryId: "agent", createdAt: "2026-11-01T00:00:00.000Z",
  updatedAt: "2026-11-01T00:00:01.000Z", output: { answer: "done" }, preset: { id: "as_1", name: "Support", version: 1 }
};
const CRON = { id: "cron_1", schedule: "@daily", timezone: "UTC", entry: "greet", threadId: null, paused: false };
const PRESET = { id: "as_1", entryId: "greet", name: "Support", versions: [], activeVersion: 1, version: 1 };

function server() {
  const calls: Call[] = [];
  const fetch = async (input: string, init?: RequestInit): Promise<Response> => {
    const url = new URL(input);
    const method = init?.method ?? "GET";
    if (method === "GET" && url.pathname.startsWith("/studio/v1/presets/")) return json(200, PRESET);
    calls.push({ method, path: url.pathname, body: typeof init?.body === "string" ? JSON.parse(init.body) as Record<string, unknown> : undefined });
    if (url.pathname.endsWith("/crons")) return json(201, CRON);
    if (method === "POST" && url.pathname.endsWith("/runs")) {
      return new Headers(init?.headers).get("prefer") === "respond-async" ? json(202, { ...RUN, status: "running" }) : json(200, RUN);
    }
    return json(200, RUN);
  };
  return { calls, client: connect(BASE, { token: TOKEN, fetch }) };
}

async function refusal(promise: Promise<unknown>): Promise<RemoteAgentError> {
  try { await promise; } catch (error) { if (error instanceof RemoteAgentError) return error; throw error; }
  throw new Error("expected a RemoteAgentError");
}

/** The body of the run start one LangGraph-form call sends. */
async function sentRun(method: "create" | "wait", payload: RemoteLangGraphRunPayload): Promise<Record<string, unknown>> {
  const { calls, client } = server();
  if (method === "create") await client.runs.create("t1", "as_1", payload);
  else await client.runs.wait("t1", "as_1", payload);
  const start = calls.find((call) => call.method === "POST" && call.path.endsWith("/runs"));
  expect(start).toBeDefined();
  return start!.body!;
}

/** The body of the one cron create a keyword call sends after the assistant lookup. */
async function sentCron(keywords: Record<string, unknown>, thread: boolean): Promise<Record<string, unknown>> {
  const { calls, client } = server();
  if (thread) await client.crons.createForThread("t1", "as_1", { schedule: "@daily", ...keywords } as unknown as RemoteCronKeywords);
  else await client.crons.create("as_1", { schedule: "@daily", ...keywords } as unknown as RemoteCronKeywords);
  expect(calls).toHaveLength(1);
  expect(calls[0]!.method).toBe("POST");
  return calls[0]!.body!;
}

describe.each(["create", "wait"] as const)("runs.%s in the LangGraph form", (method) => {
  it(`runs.${method} durability async is sent as async`, async () => {
    expect(await sentRun(method, { input: 1, durability: "async" })).toMatchObject({ durability: "async" });
  });

  it("durability sync and exit are sent as given", async () => {
    expect(await sentRun(method, { input: 1, durability: "sync" })).toMatchObject({ durability: "sync" });
    expect(await sentRun(method, { input: 1, durability: "exit" })).toMatchObject({ durability: "exit" });
  });

  it("a payload without durability sends no durability field", async () => {
    expect(await sentRun(method, { input: 1 })).not.toHaveProperty("durability");
  });
});

describe.each([["crons.create", false], ["crons.createForThread", true]] as const)("%s keywords", (_name, thread) => {
  it("a cron with checkpointDuring true sends durability async", async () => {
    expect(await sentCron({ checkpointDuring: true }, thread)).toMatchObject({ durability: "async" });
    expect(await sentCron({ checkpoint_during: true }, thread)).toMatchObject({ durability: "async" });
  });

  it("a cron with checkpointDuring false sends durability exit", async () => {
    expect(await sentCron({ checkpointDuring: false }, thread)).toMatchObject({ durability: "exit" });
  });

  it("durability async beside checkpointDuring true is taken", async () => {
    expect(await sentCron({ durability: "async", checkpointDuring: true }, thread)).toMatchObject({ durability: "async" });
  });

  it.each([["sync", true], ["exit", true], ["async", false]])(
    "durability %s with checkpointDuring %s is refused as a conflict", async (durability, checkpointDuring) => {
      const { calls, client } = server();
      const keywords = { schedule: "@daily", durability, checkpointDuring } as unknown as RemoteCronKeywords;
      const error = await refusal(thread ? client.crons.createForThread("t1", "as_1", keywords) : client.crons.create("as_1", keywords));
      expect(error.code).toBe("invalid_request");
      expect(error.message).toMatch(/conflicts with checkpointDuring/);
      expect(calls).toEqual([]);
    });

  it("durability exit without checkpointDuring is sent as exit", async () => {
    expect(await sentCron({ durability: "exit" }, thread)).toMatchObject({ durability: "exit" });
  });
});
