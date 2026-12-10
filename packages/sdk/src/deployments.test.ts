import { Buffer } from "node:buffer";
import { describe, expect, it } from "vitest";
import * as sdk from "./index.js";
import { connect as originalConnect } from "./remote/index.js";
import type {
  DeploymentClient as ExistingClient,
  DeploymentClientOptions,
  DeploymentCreateInput,
  DeploymentLogEvent
} from "@omega/agent-server/deploy-client";

// Synthetic responses only; no server, credentials, project bundle build or external requests.
const BASE = "https://deploy.example.test/omega";
const COLLECTION = `${BASE}/workspace/deployments`;
const TOKEN = "synthetic-sdk-token";
const ID = "dep-sdk-fixture";
const VIEW = { id: ID, name: "sdk-fixture", revision: 2, status: "live", url: null, studioUrl: null, message: null, liveRevision: 2 };
const DETAIL = { ...VIEW, revisions: [{ revision: 1, status: "superseded" }, { revision: 2, status: "live" }] };
const values = sdk as unknown as Record<string, unknown>;
const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });

function publicClient(options: DeploymentClientOptions): ExistingClient {
  // RED must reach this assertion, not fail module resolution, collection or construction.
  expect(values.DeploymentClient, "SDK_DEPLOYMENT_EXPORT_MISSING").toBeTypeOf("function");
  const Client = values.DeploymentClient as new (input: DeploymentClientOptions) => ExistingClient;
  return new Client(options);
}

function recorder(answer: (url: string, init: RequestInit) => Response) {
  const calls: Array<{ url: string; init: RequestInit }> = [];
  const client = publicClient({ baseUrl: BASE, token: TOKEN, fetch: async (url, init) => {
    calls.push({ url, init });
    return answer(url, init);
  } });
  return { client, calls };
}

function frame(event: string, data: unknown, id?: number): string {
  return `${id === undefined ? "" : `id: ${id}\n`}event: ${event}\ndata: ${JSON.stringify(data)}\n\n`;
}

async function collect(events: AsyncIterable<DeploymentLogEvent>): Promise<DeploymentLogEvent[]> {
  const result: DeploymentLogEvent[] = [];
  for await (const event of events) result.push(event);
  return result;
}

describe("SDK project deployment facade", () => {
  it("loads the public entry and preserves connect(url, { token })", () => {
    expect(sdk.connect).toBe(originalConnect);
    const client = sdk.connect("https://agent.example.test", { token: TOKEN, fetch: async () => json({}) });
    expect(typeof client.threads.create).toBe("function");
    expect(typeof client.runs.create).toBe("function");
    expect(typeof client.runs.stream).toBe("function");
  });

  it("exports the exact existing client and error through the public entry", async () => {
    expect(values.DeploymentClient, "SDK_DEPLOYMENT_EXPORT_MISSING").toBeTypeOf("function");
    expect(values.DeploymentClientError, "SDK_DEPLOYMENT_ERROR_EXPORT_MISSING").toBeTypeOf("function");
    // Resolve only after the missing-export assertions, so RED is an assertion failure.
    const subpath = "@omega/agent-server/deploy-client";
    const existing = await import(subpath) as Record<string, unknown>;
    expect(values.DeploymentClient).toBe(existing.DeploymentClient);
    expect(values.DeploymentClientError).toBe(existing.DeploymentClientError);
    expect(sdk.PUBLIC_SDK_VALUE_EXPORTS).toContain("DeploymentClient");
    expect(sdk.PUBLIC_SDK_VALUE_EXPORTS).toContain("DeploymentClientError");
  });

  it("create uploads and polls with a stable derived idempotency key", async () => {
    const { client, calls } = recorder((_url, init) => json({ ...VIEW, status: init.method === "POST" ? "building" : "live" }));
    // Only these bundle fields are consumed by the upload; this is not a real tar archive.
    const bundle = { archive: Buffer.from("synthetic-archive"), sha256: "a".repeat(64), contentSha256: "b".repeat(64) } as DeploymentCreateInput["bundle"];
    const input = { name: VIEW.name, bundle, pollMs: 1 };
    expect(await client.create(input)).toMatchObject({ id: ID, status: "live" });
    await client.create(input);
    expect(calls.map(({ url, init }) => [init.method, url])).toEqual([
      ["POST", COLLECTION], ["GET", `${COLLECTION}/${ID}`], ["POST", COLLECTION], ["GET", `${COLLECTION}/${ID}`]
    ]);
    const key = new Headers(calls[0]!.init.headers).get("idempotency-key");
    expect(key).toMatch(/^omega-deploy-[0-9a-f]{40}$/);
    expect(new Headers(calls[2]!.init.headers).get("idempotency-key")).toBe(key);
    expect(JSON.parse(String(calls[0]!.init.body))).toMatchObject({ protocol: "omega-deploy/1", name: VIEW.name, bundle: { data: bundle.archive.toString("base64") } });
    for (const { init } of calls) {
      expect(init.redirect).toBe("error");
      expect(init.signal).toBeInstanceOf(AbortSignal);
      expect(new Headers(init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
    }
  });

  it("list uses the project collection with the existing safe transport", async () => {
    const { client, calls } = recorder(() => json({ deployments: [VIEW] }));
    expect(await client.list()).toMatchObject([{ id: ID, liveRevision: 2 }]);
    expect(calls).toHaveLength(1);
    expect(calls[0]).toMatchObject({ url: COLLECTION, init: { method: "GET", redirect: "error" } });
    expect(new Headers(calls[0]!.init.headers).get("idempotency-key")).toBeNull();
    expect(new Headers(calls[0]!.init.headers).get("authorization")).toBe(`Bearer ${TOKEN}`);
  });

  it("get returns typed detail without extra response fields", async () => {
    const { client, calls } = recorder(() => json({ ...DETAIL, accessToken: "synthetic-response-only" }));
    const detail = await client.get(ID);
    expect(detail).toMatchObject({ id: ID, liveRevision: 2 });
    expect(detail.revisions.map(({ revision }) => revision)).toEqual([2, 1]);
    expect(detail).not.toHaveProperty("accessToken");
    expect(calls[0]).toMatchObject({ url: `${COLLECTION}/${ID}`, init: { method: "GET" } });
  });

  it("revisions reads detail rather than inventing a revisions endpoint", async () => {
    const { client, calls } = recorder(() => json(DETAIL));
    const result = await client.revisions(ID);
    expect(result.revisions.map(({ revision }) => revision)).toEqual([2, 1]);
    expect(result).toMatchObject({ id: ID, name: VIEW.name, liveRevision: 2 });
    expect(calls.map(({ url }) => url)).toEqual([`${COLLECTION}/${ID}`]);
  });

  it("rollback preserves the live-revision fence and explicit retry key", async () => {
    const { client, calls } = recorder(() => json(DETAIL, 202));
    const options = { expectLive: 2, idempotencyKey: "sdk-retry-1", reason: "fixture rollback" };
    await client.rollback(ID, 1, options);
    await client.rollback(ID, 1, options);
    expect(calls).toHaveLength(2);
    for (const { url, init } of calls) {
      expect([init.method, url]).toEqual(["POST", `${COLLECTION}/${ID}/revisions/1/rollback`]);
      expect(new Headers(init.headers).get("idempotency-key")).toBe("sdk-retry-1");
      expect(JSON.parse(String(init.body))).toEqual({ expectedRevision: 2, reason: "fixture rollback" });
    }
  });

  it("logs resumes a dropped build stream with Last-Event-ID and ends", async () => {
    let request = 0;
    const { client, calls } = recorder(() => new Response(request++ === 0
      ? frame("log", { seq: 1, at: "t1", line: "building", source: "build", revision: 2 }, 1)
      : frame("log", { seq: 2, at: "t2", line: "live", source: "build", revision: 2 }, 2) + frame("end", { reason: "complete" }),
    { headers: { "content-type": "text/event-stream" } }));
    expect(await collect(client.logs(ID, { source: "build", revision: 2, follow: true, reconnectDelayMs: 1 }))).toEqual([
      { kind: "line", seq: 1, at: "t1", line: "building", source: "build", revision: 2 },
      { kind: "line", seq: 2, at: "t2", line: "live", source: "build", revision: 2 },
      { kind: "end", reason: "complete" }
    ]);
    expect(calls).toHaveLength(2);
    expect(new Headers(calls[1]!.init.headers).get("last-event-id")).toBe("1");
    expect(calls[0]!.url).toBe(`${COLLECTION}/${ID}/logs?source=build&revision=2`);
    expect(new Headers(calls[0]!.init.headers).get("accept")).toBe("text/event-stream");
  });

  it("preserves the existing typed conflict error", async () => {
    const { client } = recorder(() => json({ error: { code: "revision_conflict", detail: { liveRevision: 3 } } }, 409));
    const caught: unknown = await client.rollback(ID, 1, { expectLive: 2 }).catch((error: unknown) => error);
    expect(caught).toBeInstanceOf(values.DeploymentClientError as typeof Error);
    expect(caught).toMatchObject({ code: "conflict", serverCode: "revision_conflict", liveRevision: 3 });
  });
});
