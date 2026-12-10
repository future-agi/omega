// Who started a run, as Studio stamps it at the start (`startedBy` on the run view and its list item): an API client with
// the userId and whether it sent metadata (never the metadata itself, which stays behind ?include=request), and the Studio
// page's own Graph start (x-studio-started-in: graph), which is a person. Read back over HTTP from a real Studio server.
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioWorkflowFixture } from "../server.js";

const TOKEN = Buffer.alloc(32, 45).toString("base64url");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const fixture: StudioWorkflowFixture = { workflow: {
  id: "started-by", name: "Started by", entryNodeIds: ["out"], outputNodeId: "out", nodes: [{ id: "out", kind: "output" }], edges: []
} };

async function server() {
  const started = await startStudioServer({ token: TOKEN, port: 0, fixture, store: new InMemoryWorkflowRunStore() });
  cleanups.push(() => started.close());
  const client = new StudioClient({ baseUrl: started.url, token: TOKEN });
  const get = async (route: string) => {
    const response = await fetch(`${started.url}${route}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return await response.json() as Record<string, any>;
  };
  const post = async (route: string, body: unknown, headers: Record<string, string> = {}) => {
    const response = await fetch(`${started.url}${route}`, {
      method: "POST", headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", ...headers }, body: JSON.stringify(body)
    });
    return await response.json() as Record<string, any>;
  };
  return { client, get, post };
}

describe("who started a run", () => {
  it("is an API client for a run started over the API, with the userId it sent and that it sent metadata", async () => {
    const { get, post } = await server();
    const run = await post("/studio/v1/runs", { input: { question: "hello" }, userId: "api-client-7", metadata: { source: "billing-sync" } });
    const view = await get(`/studio/v1/runs/${run.id}`);
    expect(view.startedBy).toEqual({ kind: "api", userId: "api-client-7", hasMetadata: true });
    // The metadata itself is read only with include=request.
    expect(JSON.stringify(view)).not.toContain("billing-sync");
    expect((await get(`/studio/v1/runs/${run.id}?include=request`)).request.metadata).toEqual({ source: "billing-sync" });
    expect((await get("/studio/v1/runs")).runs[0].startedBy).toEqual({ kind: "api", userId: "api-client-7", hasMetadata: true });
  });

  it("is an API client with nothing more when the run named no user and sent no metadata", async () => {
    const { get, post } = await server();
    const run = await post("/studio/v1/runs", { input: { question: "hello" } });
    expect((await get(`/studio/v1/runs/${run.id}`)).startedBy).toEqual({ kind: "api" });
  });

  it("is the person at this Studio for a run its page started in Graph", async () => {
    const { client, get } = await server();
    const thread = await client.createThread({});
    const run = await client.runOnThread(thread.id, { input: { question: "hello" } }, { startedIn: "graph" });
    expect((await get(`/studio/v1/runs/${run.id}`)).startedBy).toEqual({ kind: "person", via: "graph" });
    const listed = await get(`/studio/v1/threads/${thread.id}/runs`);
    expect(listed.runs[0].startedBy).toEqual({ kind: "person", via: "graph" });
  });

  it("is not stamped on a Run again, whose lineage says where it came from", async () => {
    const { client, get } = await server();
    const first = await client.run({ input: { question: "hello" } });
    const again = await client.rerun(first.id);
    expect(await get(`/studio/v1/runs/${again.id}`)).not.toHaveProperty("startedBy");
  });

  it("treats channelStartedBy as display-only without changing authorization, permissions, or limits", async () => {
    const started = await startStudioServer({
      token: TOKEN, port: 0, fixture, store: new InMemoryWorkflowRunStore(),
      identity: { mode: "serve", deployment: null, authHandlers: true },
      maxRequestBodyBytes: 512, trustedRunBodyBytes: 1024
    });
    cleanups.push(() => started.close());
    const call = async (method: string, route: string, body?: unknown, headers: Record<string, string> = {}) => {
      const response = await fetch(`${started.url}${route}`, {
        method,
        headers: { authorization: `Bearer ${TOKEN}`, ...(body === undefined ? {} : { "content-type": "application/json" }), ...headers },
        ...(body === undefined ? {} : { body: JSON.stringify(body) })
      });
      return { status: response.status, body: await response.json() as Record<string, any> };
    };
    const stamp = JSON.stringify({ owner: "channel:teams:tenant-1:aad-one" });
    const otherScope = JSON.stringify({ owner: "channel:teams:tenant-1:other" });
    const actor = { "x-omega-actor": "channel:teams:tenant-1:aad-one" };
    const trusted = { "x-omega-run-body-limit": "1", ...actor };
    const allowPreset = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
    const created = await call("POST", "/studio/v1/threads", {}, { "x-omega-thread-stamp": stamp, ...actor });
    expect(created.status).toBe(201);
    const threadId = created.body.id as string;

    const makeBody = (admission: string, withStartedBy: boolean, extra: Record<string, unknown> = {}) => ({
      input: { question: "hello" },
      ...extra,
      metadata: {
        channelInboxAdmission: admission,
        ...(withStartedBy ? { channelStartedBy: { channel: "Teams", userId: "aad-other" } } : {}),
        ...(extra.metadata as Record<string, unknown> | undefined)
      }
    });

    // Authorization: missing preset decision is refused identically with and without channelStartedBy.
    const noDecisionWithout = await call("POST", `/studio/v1/threads/${threadId}/runs`, makeBody("1".repeat(64), false), trusted);
    const noDecisionWith = await call("POST", `/studio/v1/threads/${threadId}/runs`, makeBody("2".repeat(64), true), trusted);
    expect(noDecisionWithout.status).toBe(403);
    expect(noDecisionWith.status).toBe(noDecisionWithout.status);
    expect(noDecisionWith.body.error.code).toBe(noDecisionWithout.body.error.code);

    // Authorization: thread creation without front approval is refused identically with and without channelStartedBy.
    const noCreateWithout = await call("POST", "/studio/v1/threads/missing-without/runs",
      makeBody("3".repeat(64), false, { ifNotExists: "create" }), { ...trusted, ...allowPreset });
    const noCreateWith = await call("POST", "/studio/v1/threads/missing-with/runs",
      makeBody("4".repeat(64), true, { ifNotExists: "create" }), { ...trusted, ...allowPreset });
    expect(noCreateWithout.status).toBe(404);
    expect(noCreateWith.status).toBe(noCreateWithout.status);
    expect(noCreateWith.body.error.code).toBe(noCreateWithout.body.error.code);

    // Limits: untrusted body cap, trusted body cap, and step limit refuse identically with and without channelStartedBy.
    const untrustedLimitWithout = await call("POST", `/studio/v1/threads/${threadId}/runs`,
      makeBody("5".repeat(64), false, { input: { question: "x".repeat(600) } }), { ...actor, ...allowPreset });
    const untrustedLimitWith = await call("POST", `/studio/v1/threads/${threadId}/runs`,
      makeBody("6".repeat(64), true, { input: { question: "x".repeat(600) } }), { ...actor, ...allowPreset });
    expect(untrustedLimitWithout.status).toBe(413);
    expect(untrustedLimitWith.status).toBe(untrustedLimitWithout.status);
    expect(untrustedLimitWith.body.error.code).toBe(untrustedLimitWithout.body.error.code);

    const trustedLimitWithout = await call("POST", `/studio/v1/threads/${threadId}/runs`,
      makeBody("7".repeat(64), false, { input: { question: "x".repeat(1200) } }), { ...trusted, ...allowPreset });
    const trustedLimitWith = await call("POST", `/studio/v1/threads/${threadId}/runs`,
      makeBody("8".repeat(64), true, { input: { question: "x".repeat(1200) } }), { ...trusted, ...allowPreset });
    expect(trustedLimitWithout.status).toBe(413);
    expect(trustedLimitWith.status).toBe(trustedLimitWithout.status);
    expect(trustedLimitWith.body.error.code).toBe(trustedLimitWithout.body.error.code);

    const stepLimitWithout = await call("POST", `/studio/v1/threads/${threadId}/runs`,
      makeBody("9".repeat(64), false, { metadata: { studioStepLimit: 10001 } }), { ...trusted, ...allowPreset });
    const stepLimitWith = await call("POST", `/studio/v1/threads/${threadId}/runs`,
      makeBody("0".repeat(64), true, { metadata: { studioStepLimit: 10001 } }), { ...trusted, ...allowPreset });
    expect(stepLimitWithout.status).toBe(400);
    expect(stepLimitWith.status).toBe(stepLimitWithout.status);
    expect(stepLimitWith.body.error.code).toBe(stepLimitWithout.body.error.code);

    // Permissions and allowed actions: identical status, output, policy, scope visibility, and receipt actor; only startedBy differs.
    const okWithout = await call("POST", `/studio/v1/threads/${threadId}/runs`, makeBody("a".repeat(64), false), { ...trusted, ...allowPreset });
    const okWith = await call("POST", `/studio/v1/threads/${threadId}/runs`, makeBody("b".repeat(64), true), { ...trusted, ...allowPreset });
    expect(okWithout.status).toBe(200);
    expect(okWith.status).toBe(200);
    const viewWithout = await call("GET", `/studio/v1/runs/${okWithout.body.id}`);
    const viewWith = await call("GET", `/studio/v1/runs/${okWith.body.id}`);
    expect(viewWithout.body.startedBy).toEqual({ kind: "api" });
    expect(viewWith.body.startedBy).toEqual({ kind: "api", channel: "Teams", name: "aad-other" });
    expect(viewWith.body.status).toBe(viewWithout.body.status);
    expect(viewWith.body.output).toEqual(viewWithout.body.output);
    expect(viewWith.body.policy).toEqual(viewWithout.body.policy);

    const hiddenList = await call("GET", "/studio/v1/runs", undefined, { "x-omega-thread-scope": otherScope });
    expect(hiddenList.body.runs).toEqual([]);
    const ownerList = await call("GET", "/studio/v1/runs", undefined, { "x-omega-thread-scope": stamp });
    expect((ownerList.body.runs as Array<{ id: string }>).map((run) => run.id).sort()).toEqual([okWithout.body.id, okWith.body.id].sort());

    const receiptsWithout = await call("GET", `/studio/v1/receipts?runId=${encodeURIComponent(okWithout.body.id)}`, undefined, { "x-omega-thread-scope": stamp });
    const receiptsWith = await call("GET", `/studio/v1/receipts?runId=${encodeURIComponent(okWith.body.id)}`, undefined, { "x-omega-thread-scope": stamp });
    expect(receiptsWithout.status).toBe(200);
    expect(receiptsWith.status).toBe(200);
    expect(receiptsWithout.body.receipts).toHaveLength(1);
    const summarizeReceipts = (list: Array<{ actor: string; action: string }>) => list.map(({ actor: receiptActor, action }) => ({ actor: receiptActor, action }));
    expect(summarizeReceipts(receiptsWith.body.receipts)).toEqual(summarizeReceipts(receiptsWithout.body.receipts));
    expect(summarizeReceipts(receiptsWith.body.receipts)).toEqual([{ actor: "channel:teams:tenant-1:aad-one", action: "run.start" }]);
  });
});
