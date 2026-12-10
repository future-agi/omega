// A join that asked for an early head and fails after it answers with the run start failure document, as a start
// does: the status line is the head's 200, the body names the failure, and the connection is not destroyed.
import http from "node:http";
import { afterEach, describe, expect, it, vi } from "vitest";
import { InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry } from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient, StudioProtocolError } from "@omega/studio-protocol";
import { startStudioServer, type StudioWorkflowFixture } from "../server.js";

const failing = vi.hoisted(() => ({ on: false }));
vi.mock("../threads/run-join.js", async (importOriginal) => {
  const original = await importOriginal<typeof import("../threads/run-join.js")>();
  return {
    ...original,
    joinStudioRun: async (...args: Parameters<typeof original.joinStudioRun>) => {
      if (failing.on) throw new StudioProtocolError("run_failed", "the join failed after its head", 500);
      return original.joinStudioRun(...args);
    }
  };
});

const TOKEN = Buffer.alloc(32, 45).toString("base64url");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { failing.on = false; for (const close of cleanups.splice(0).reverse()) await close(); });

function fixtureOf(): StudioWorkflowFixture {
  const model = scriptedModel({ id: "join-fail-local", turns: ["Done"] });
  return {
    workflow: {
      id: "join", name: "Join", entryNodeIds: ["answer"], outputNodeId: "answer",
      nodes: [{ id: "answer", kind: "agent", config: { agentId: "agent" } }], edges: []
    },
    runnerOptions: {
      runtime: new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry().register(model) }),
      agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Reply", tools: [] }]
    }
  };
}

function join(url: string, runId: string, prefer?: string): Promise<{ status: number; complete: boolean; text: string }> {
  return new Promise((resolve, reject) => {
    const headers = { authorization: `Bearer ${TOKEN}`, ...(prefer === undefined ? {} : { prefer }) };
    http.get(new URL(`/studio/v1/runs/${runId}/join`, url), { headers }, (res) => {
      const chunks: Buffer[] = [];
      res.on("data", (chunk: Buffer) => chunks.push(chunk));
      res.on("end", () => resolve({ status: res.statusCode ?? 0, complete: res.complete, text: Buffer.concat(chunks).toString("utf8") }));
      res.on("error", reject);
    }).on("error", reject);
  });
}

describe("GET /studio/v1/runs/{id}/join failing after its early head", () => {
  it("sends the failure document under the head's 200 and ends the response cleanly", async () => {
    const server = await startStudioServer({ token: TOKEN, port: 0, fixture: fixtureOf(), store: new InMemoryWorkflowRunStore() });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
    const accepted = await client.run({ input: "hello" }, { background: true });
    failing.on = true;
    const seen = await join(server.url, accepted.id, "respond-early");
    expect(seen.status).toBe(200);
    expect(seen.complete).toBe(true);
    expect(JSON.parse(seen.text)).toEqual({ status: 500, error: { code: "run_failed", message: "the join failed after its head" } });
  });

  it("answers the failure under its own status when the join did not ask for an early head", async () => {
    const server = await startStudioServer({ token: TOKEN, port: 0, fixture: fixtureOf(), store: new InMemoryWorkflowRunStore() });
    cleanups.push(() => server.close());
    const client = new StudioClient({ baseUrl: server.url, token: TOKEN });
    const accepted = await client.run({ input: "hello" }, { background: true });
    failing.on = true;
    const seen = await join(server.url, accepted.id);
    expect(seen.status).toBe(500);
    expect(JSON.parse(seen.text)).toMatchObject({ error: { code: "run_failed" } });
  });
});
