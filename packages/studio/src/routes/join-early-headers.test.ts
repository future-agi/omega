import http from "node:http";
import { afterEach, describe, expect, it } from "vitest";
import {
  InMemoryWorkflowRunStore, OmegaRuntime, ProviderRegistry
} from "@omega/core";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer, type StudioWorkflowFixture } from "../server.js";

const TOKEN = Buffer.alloc(32, 44).toString("base64url");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

function gated() {
  let release!: () => void, enter!: () => void;
  const gate = new Promise<void>((resolve) => { release = resolve; });
  const entered = new Promise<void>((resolve) => { enter = resolve; });
  const model = scriptedModel({ id: "join-local", turns: [async () => { enter(); await gate; return "Done"; }] });
  const fixture: StudioWorkflowFixture = {
    workflow: {
      id: "join", name: "Join", entryNodeIds: ["answer"], outputNodeId: "answer",
      nodes: [{ id: "answer", kind: "agent", config: { agentId: "agent" } }], edges: []
    },
    runnerOptions: {
      runtime: new OmegaRuntime({ autoTracing: false, providers: new ProviderRegistry().register(model) }),
      agents: [{ id: "agent", name: "Agent", model: model.id, instructions: "Reply", tools: [] }]
    }
  };
  return { fixture, entered, release };
}

async function start(fixture: StudioWorkflowFixture) {
  const server = await startStudioServer({ token: TOKEN, port: 0, fixture, store: new InMemoryWorkflowRunStore() });
  cleanups.push(() => server.close());
  return { server, client: new StudioClient({ baseUrl: server.url, token: TOKEN }) };
}

interface Seen { readonly status: number; readonly headers: http.IncomingHttpHeaders; readonly headersAt: number;
  readonly body: Promise<{ text: string; endedAt: number }>; }

/** Resolves when the response headers arrive; `body` resolves when the response ends. */
function get(url: string, pathname: string, extra: Record<string, string> = {}): Promise<Seen> {
  return new Promise((resolve, reject) => {
    const req = http.get(new URL(pathname, url), { headers: { authorization: `Bearer ${TOKEN}`, ...extra } }, (res) => {
      const headersAt = Date.now();
      const body = new Promise<{ text: string; endedAt: number }>((done, fail) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => done({ text: Buffer.concat(chunks).toString("utf8"), endedAt: Date.now() }));
        res.on("error", fail);
      });
      body.catch(() => undefined);
      resolve({ status: res.statusCode ?? 0, headers: res.headers, headersAt, body });
    });
    req.on("error", reject);
  });
}

describe("GET /studio/v1/runs/{id}/join", () => {
  it("sends its status line and headers before the run settles, then the run view, for a join that asks with Prefer: respond-early", async () => {
    const gate = gated();
    const { server, client } = await start(gate.fixture);
    const accepted = await client.run({ input: "hello" }, { background: true });
    await gate.entered;
    const seen = await Promise.race([
      get(server.url, `/studio/v1/runs/${accepted.id}/join`, { prefer: "respond-early" }),
      new Promise<"late">((resolve) => setTimeout(() => resolve("late"), 2000))
    ]);
    if (seen === "late") gate.release();
    expect(seen).not.toBe("late");
    const early = seen as Seen;
    expect(early.status).toBe(200);
    expect(early.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(early.headers["content-length"]).toBeUndefined();
    expect((await client.getRun(accepted.id)).status).toBe("running");
    gate.release();
    const { text } = await early.body;
    const view = JSON.parse(text);
    expect(view.status).toBe("succeeded");
    expect(view).toEqual(await client.getRun(accepted.id));
  });

  it("answers once, when the run settles, for a join that does not ask for an early head", async () => {
    const gate = gated();
    const { server, client } = await start(gate.fixture);
    const accepted = await client.run({ input: "hello" }, { background: true });
    await gate.entered;
    const pending = get(server.url, `/studio/v1/runs/${accepted.id}/join`);
    const quiet = await Promise.race([pending, new Promise<"quiet">((resolve) => setTimeout(() => resolve("quiet"), 500))]);
    expect(quiet).toBe("quiet");
    gate.release();
    const seen = await pending;
    expect(seen.status).toBe(200);
    expect(seen.headers["content-length"]).toBeDefined();
    expect(JSON.parse((await seen.body).text)).toEqual(await client.getRun(accepted.id));
  });

  it("answers an unknown run 404 with the protocol error body", async () => {
    const { server } = await start(gated().fixture);
    const seen = await get(server.url, "/studio/v1/runs/workflow_run_missing/join");
    expect(seen.status).toBe(404);
    expect(seen.headers["content-type"]).toBe("application/json; charset=utf-8");
    expect(JSON.parse((await seen.body).text)).toMatchObject({ error: { code: "not_found", message: "run workflow_run_missing was not found" } });
  });

  it("answers a settled run with the same view and headers as before", async () => {
    const gate = gated();
    const { server, client } = await start(gate.fixture);
    const accepted = await client.run({ input: "hello" }, { background: true });
    await gate.entered;
    gate.release();
    await client.join(accepted.id);
    const seen = await get(server.url, `/studio/v1/runs/${accepted.id}/join`);
    expect(seen.status).toBe(200);
    expect(seen.headers["content-type"]).toBe("application/json; charset=utf-8");
    const { text } = await seen.body;
    expect(JSON.parse(text)).toEqual(await client.getRun(accepted.id));
  });
});
