// `GET /studio/v1/runs/{id}?include=request` adds what the run was started with; the default view never does (request metadata is
// not published beside a run: run-request-metadata.test.ts).
import { afterEach, describe, expect, it } from "vitest";
import { InMemoryWorkflowRunStore } from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioWorkflowFixture } from "./server.js";

const TOKEN = Buffer.alloc(32, 44).toString("base64url");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const fixture: StudioWorkflowFixture = { workflow: {
  id: "request-view", name: "Request view", entryNodeIds: ["out"], outputNodeId: "out", nodes: [{ id: "out", kind: "output" }], edges: []
} };

async function started(metadata: Record<string, unknown>, input: unknown = { question: "hello" }) {
  const server = await startStudioServer({ token: TOKEN, port: 0, fixture, store: new InMemoryWorkflowRunStore() });
  cleanups.push(() => server.close());
  const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
  const run = await client.run({ input, metadata } as never);
  const read = async (query: string) => {
    const response = await fetch(`${server.url}/studio/v1/runs/${run.id}${query}`, { headers: { authorization: `Bearer ${TOKEN}` } });
    return { status: response.status, body: await response.json() as Record<string, any> };
  };
  return { read };
}

describe("a run's request on the run view", () => {
  it("is absent from the default view, and shows the caller's metadata and input with include=request", async () => {
    const { read } = await started({ k: "v", nested: { a: 1 } });
    expect((await read("")).body).not.toHaveProperty("request");
    const included = await read("?include=request");
    expect(included.status).toBe(200);
    expect(included.body.request).toEqual({ metadata: { k: "v", nested: { a: 1 } }, input: { question: "hello" } });
  });

  it("leaves out the keys the server owns", async () => {
    // Studio refuses `workflowApprovals`, `workflowResumes` and `workflowRunClaim` in a request; the keys it accepts and owns are left out.
    const { read } = await started({ k: "v", studioNote: 1, "omega:note": ["x"], threadState: { s: 1 } });
    const { request } = (await read("?include=request")).body;
    expect(Object.keys(request.metadata)).toEqual(["k"]);
  });

  it("refuses an include other than request, or a repeated one", async () => {
    const { read } = await started({ k: "v" });
    expect((await read("?include=checkpoints")).status).toBe(400);
    expect((await read("?include=request&include=request")).status).toBe(400);
  });
});
