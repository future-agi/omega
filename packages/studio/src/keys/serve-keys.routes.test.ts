// Model keys under omega serve, in Studio itself (the front server's auth table keeps giving and forgetting a key to the operator).
// Studio answers giving and forgetting a session key under serve as in dev (the front's auth table keeps them to the operator), and reads an entry's
// model need from variable names only: no outbound call checks the deployment's gateway key. The gateway is a mock on
// 127.0.0.1 (the explicit-loopback allowance), and every global fetch is watched.

import { mkdtempSync, rmSync } from "node:fs";
import { createServer, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import { withStudioToken } from "@omega/studio-protocol";
import { mintStudioToken } from "../auth/token.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioSessionKeys } from "./session-keys.js";

const TOKEN = mintStudioToken();
const ENV_KEY = ["sk", "agentcc", "serve-env-key-not-real-0042"].join("-");
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
  vi.restoreAllMocks();
});

async function mockGateway(): Promise<{ readonly url: string; readonly asked: string[] }> {
  const asked: string[] = [];
  const server: Server = createServer((req, res) => {
    asked.push(req.url ?? "");
    req.resume();
    res.writeHead(200, { "content-type": "application/json" });
    res.end(JSON.stringify({ object: "list", data: [{ id: "openai/gpt-4o-mini", object: "model", owned_by: "openai" }] }));
  });
  await new Promise<void>((resolve) => { server.listen(0, "127.0.0.1", () => resolve()); });
  const { port } = server.address() as AddressInfo;
  cleanups.push(async () => {
    server.closeAllConnections();
    await new Promise<void>((resolve) => { server.close(() => resolve()); });
  });
  return { url: `http://127.0.0.1:${port}/v1`, asked };
}

function declared(id: string, model: string) {
  return {
    id, kind: "agent", label: id, source: { module: `./entries/${id}.ts`, export: "agent" },
    body: { agent: { id: `${id}-0`, model, instructions: "" } as never, agents: [], tools: [] }
  };
}

async function start(env: NodeJS.ProcessEnv): Promise<StudioServerHandle> {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-studio-serve-keys-"));
  const project: StudioProject = {
    name: "serve-keys-unit", root: dir, source: "manifest", secretValues: [],
    entries: [declared("gateway-agent", "futureagi:openai/gpt-4o-mini"), declared("openai-agent", "openai:gpt-4o-mini")]
  };
  const devStore = await StudioDevStore.open({ location: path.join(dir, ".omega", "studio", "studio.sqlite") });
  const server = await startStudioServer({
    token: TOKEN, project, devStore, sessionKeys: new StudioSessionKeys({ env, oneKeyRoute: true }), identity: { mode: "serve" }
  });
  cleanups.push(async () => { await server.close(); devStore.close(); rmSync(dir, { recursive: true, force: true }); });
  return server;
}

async function call(server: StudioServerHandle, method: string, route: string, body?: unknown): Promise<{ status: number; body: any }> {
  const response = await globalThis.fetch(server.url + route, withStudioToken(TOKEN, {
    method, headers: body === undefined ? {} : { "content-type": "application/json" }, ...(body === undefined ? {} : { body: JSON.stringify(body) })
  }));
  const text = await response.text();
  return { status: response.status, body: text === "" ? undefined : JSON.parse(text) };
}

describe("model keys under omega serve, in Studio itself", () => {
  it("under serve POST /model-keys and DELETE /model-keys/{provider} are Studio's own routes, as in dev (the front's auth table keeps them to the operator)", async () => {
    const server = await start({ OPENAI_API_KEY: "sk-not-a-real-key" });
    for (const [method, route, body] of [
      ["POST", "/studio/v1/model-keys", { provider: "no-such-provider", key: "sk-made-up-session-key" }], ["DELETE", "/studio/v1/model-keys/no-such-provider", undefined]
    ] as const) {
      const answer = await call(server, method, route, body);
      expect(answer.status, `${method} ${route}`).toBe(404);
      expect(answer.body?.error?.code, `${method} ${route}`).toBe("not_found");
    }
    // Forgetting a provider that holds no session key is not an error, and the environment's key stays the source.
    expect((await call(server, "DELETE", "/studio/v1/model-keys/openai")).status).toBe(200);
    expect((await call(server, "GET", "/studio/v1/model-keys")).body.providers.find((item: { id: string }) => item.id === "openai"))
      .toMatchObject({ source: "environment" });
  });

  it("the serve model-need read makes no outbound request", async () => {
    const gateway = await mockGateway();
    const server = await start({ AGENTCC_API_KEY: ENV_KEY, AGENTCC_BASE_URL: gateway.url });
    const real = globalThis.fetch;
    const outbound: string[] = [];
    vi.spyOn(globalThis, "fetch").mockImplementation((input, init) => {
      const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
      if (!url.startsWith(server.url)) outbound.push(url);
      return real(input, init);
    });
    const need = await call(server, "GET", "/studio/v1/entries/gateway-agent/model-need");
    expect(need.status).toBe(200);
    expect(need.body).toMatchObject({ entryId: "gateway-agent", model: "futureagi:openai/gpt-4o-mini" });
    expect(outbound).toEqual([]);
    expect(gateway.asked).toEqual([]);
    // Names only: the key is set and goes to a gateway URL Studio takes, so the model counts as ready.
    expect(need.body.ready).toBe(true);
  });
});
