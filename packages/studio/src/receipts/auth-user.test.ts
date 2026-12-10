// gwcv2 S6, Studio side: serve's private x-omega-auth-user header is decoded strictly, honoured only in serve mode,
// and reaches a LangGraph bridge run (serverAuthUser) only from the request that starts or re-enters it. Scripted
// omega-bridge/1 transport (a simulation, NOT a Python/LangGraph run) behind real Studio HTTP routes and SQLite.
import type { IncomingMessage } from "node:http";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { BridgeClient, BridgeThreadStore, bridgeEntryKind, type BridgeDescribedEntry, type BridgeRunRequest } from "@omega/studio-adapter-bridge";
import { StudioClient } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { decodeServeAuthUser, encodeServeAuthUser, SERVE_AUTH_USER_HEADER, studioServerAuthUser, type ServeAuthUser } from "./auth-user.js";
// Under omega serve every run start carries the front's preset decision (presets/decision.ts); these runs use no preset.
const PRESET_DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const decidedFetch: typeof fetch = (url, init) => fetch(url, { ...init, headers: { ...Object.fromEntries(new Headers(init?.headers)), ...PRESET_DECISION } });

const cleanups: Array<() => Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const USER: ServeAuthUser = { identity: "alice", permissions: ["threads:read"], display: { name: "Alice" } };
const b64 = (text: string) => Buffer.from(text, "utf8").toString("base64url");
const encoded = (user: ServeAuthUser) => (encodeServeAuthUser(user) as { value: string }).value;

describe("decodeServeAuthUser is strict: anything but the front's exact encoding is no user", () => {
  it("round-trips the front's encoding", () => {
    expect(decodeServeAuthUser(encoded(USER))).toEqual(USER);
    expect(decodeServeAuthUser(encoded({ identity: "dispatch:w", permissions: [] }))).toEqual({ identity: "dispatch:w", permissions: [] });
  });

  it.each([
    ["raw JSON instead of base64url", JSON.stringify(USER)],
    ["base64 with padding", `${encoded(USER)}=`],
    ["an extra key", b64('{"identity":"alice","permissions":[],"admin":true}')],
    ["a duplicate key", b64('{"identity":"mallory","identity":"alice","permissions":[]}')],
    ["an extra display key", b64('{"identity":"alice","permissions":[],"display":{"name":"A","role":"admin"}}')],
    ["a wrong type", b64('{"identity":"alice","permissions":"admin"}')],
    ["a numeric permission", b64('{"identity":"alice","permissions":[1]}')],
    ["a permission outside the bridge's characters", b64('{"identity":"alice","permissions":["docs/read"]}')],
    ["other spacing", b64('{"identity": "alice","permissions":[]}')],
    ["another key order", b64('{"permissions":[],"identity":"alice"}')],
    ["an empty display", b64('{"identity":"alice","permissions":[],"display":{}}')],
    ["invalid UTF-8", Buffer.from([0x7b, 0xff, 0x7d]).toString("base64url")],
    ["more than 4 KiB", b64(JSON.stringify({ identity: "alice", permissions: Array.from({ length: 64 }, (_, i) => `${"p".repeat(60)}${i}`) }))],
    ["a 257-character identity", b64(JSON.stringify({ identity: "i".repeat(257), permissions: [] }))],
    ["65 permissions", b64(JSON.stringify({ identity: "alice", permissions: Array.from({ length: 65 }, (_, i) => `p${i}`) }))],
    ["a control character", b64(JSON.stringify({ identity: "ali\u0000ce", permissions: [] }))],
    ["a lone surrogate", b64(JSON.stringify({ identity: "ali\ud800ce", permissions: [] }))],
    ["empty", ""]
  ])("%s", (_label, value) => expect(decodeServeAuthUser(value)).toBeUndefined());

  it("the front refuses out-of-bounds users whole, never truncated", () => {
    expect(encodeServeAuthUser({ identity: "i".repeat(257), permissions: [] })).toEqual({ refused: "identity_invalid" });
    expect(encodeServeAuthUser({ identity: "a", permissions: Array.from({ length: 65 }, (_, i) => `p${i}`) })).toEqual({ refused: "permissions_invalid" });
    expect(encodeServeAuthUser({ identity: "a", permissions: [], display: { name: "n".repeat(257) } })).toEqual({ refused: "display_invalid" });
    expect(encodeServeAuthUser({ identity: "a", permissions: ["read write"] })).toEqual({ refused: "permissions_invalid" });
    expect(encodeServeAuthUser({ identity: "a", permissions: Array.from({ length: 64 }, (_, i) => `${"p".repeat(120)}${i}`) })).toEqual({ refused: "too_large" });
  });
});

describe("studioServerAuthUser trusts only serve's private listener and exactly one header", () => {
  const req = (raw: string[]): IncomingMessage => {
    const headers: Record<string, string> = {};
    for (let i = 0; i < raw.length; i += 2) {
      const name = raw[i]!.toLowerCase();
      headers[name] = headers[name] === undefined ? raw[i + 1]! : `${headers[name]}, ${raw[i + 1]!}`;
    }
    return { headers, rawHeaders: raw } as unknown as IncomingMessage;
  };
  const serve = { identity: { mode: "serve" } } as never, dev = { identity: { mode: "dev" } } as never;
  it("reads one header in serve mode, and nothing in dev mode or from a repeated header", () => {
    expect(studioServerAuthUser({ req: req([SERVE_AUTH_USER_HEADER, encoded(USER)]), state: serve, tokenAccepted: true })).toEqual(USER);
    expect(studioServerAuthUser({ req: req([SERVE_AUTH_USER_HEADER, encoded(USER)]), state: dev, tokenAccepted: true })).toBeUndefined();
    expect(studioServerAuthUser({ req: req(["X-Omega-Auth-User", encoded(USER), "x-omega-auth-user", encoded(USER)]), state: serve, tokenAccepted: true })).toBeUndefined();
    expect(studioServerAuthUser({ req: req([]), state: serve, tokenAccepted: true })).toBeUndefined();
  });
  it("ignores the header on a request whose context does not say the token was accepted", () => {
    const withHeader = req([SERVE_AUTH_USER_HEADER, encoded(USER)]);
    expect(studioServerAuthUser({ req: withHeader, state: serve, tokenAccepted: true } as never)).toEqual(USER);
    expect(studioServerAuthUser({ req: withHeader, state: serve } as never)).toBeUndefined();
    expect(studioServerAuthUser({ req: withHeader, state: serve, tokenAccepted: false } as never)).toBeUndefined();
  });
});

const graph: BridgeDescribedEntry = {
  id: "graph", label: "Simulated LangGraph", framework: "langgraph", state: "native", streams: [], interrupts: true, requiredEnv: []
};
const other: BridgeDescribedEntry = { ...graph, id: "other", label: "Another framework", framework: "crewai" };

async function studio(mode: "serve" | "dev") {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-auth-user", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const dataRoot = path.join(root, ".omega", "bridge");
  await mkdir(dataRoot, { recursive: true });
  const requests: BridgeRunRequest[] = [];
  const bridge = new BridgeClient({ port: 1, token: "simulation-only" }, async (url, init) => {
    if (!url.endsWith("/omega-bridge/v1/runs") || init.method !== "POST") return Response.json({});
    requests.push(JSON.parse(String(init.body)) as BridgeRunRequest);
    return new Response(`event: final\ndata: ${JSON.stringify({ output: "done" })}\n\n`, { headers: { "content-type": "text/event-stream" } });
  });
  const entry = (described: BridgeDescribedEntry) => ({ id: described.id, kind: "bridge", label: described.label,
    source: { module: "./omega.studio.json#bridge", export: described.id },
    body: bridgeEntryKind.load({ omegaBridgeEntry: true, entry: described, client: bridge, threads: new BridgeThreadStore(dataRoot, described.id),
      hidden: [], lastLine: () => "" }) });
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  const server = await startStudioServer({ devStore, ...(mode === "serve" ? { identity: { mode: "serve", deployment: null, authHandlers: false } } : {}),
    project: { root, name: "auth-user-simulation", source: "manifest", secretValues: [], entries: [entry(graph), entry(other)] } } as never);
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token, fetch: (input, init) => {
    const headers = new Headers(init?.headers);
    headers.set(SERVE_AUTH_USER_HEADER, encoded(USER));
    return decidedFetch(input, { ...init, headers });
  } });
  return { client, requests };
}

describe("a bridge run gets serverAuthUser only from the live serve request that starts it", () => {
  it("serve mode: a LangGraph run carries it; another framework's run and a dev-mode Studio never do", async () => {
    const served = await studio("serve");
    expect((await served.client.run({ entry: "graph", input: "hello" })).status).toBe("succeeded");
    expect(served.requests.at(-1)?.serverAuthUser).toEqual(USER);
    expect((await served.client.run({ entry: "other", input: "hello" })).status).toBe("succeeded");
    expect(served.requests.at(-1)).not.toHaveProperty("serverAuthUser");
    const dev = await studio("dev");
    expect((await dev.client.run({ entry: "graph", input: "hello" })).status).toBe("succeeded");
    expect(dev.requests.at(-1)).not.toHaveProperty("serverAuthUser");
  });

  it("a scheduled (afterSeconds) start, which runs after its request has been answered, carries none", async () => {
    const served = await studio("serve");
    // The client waits for the run; it still started from the scheduler, not from the request.
    expect((await served.client.run({ entry: "graph", input: "later", afterSeconds: 1 } as never)).status).toBe("succeeded");
    const deadline = Date.now() + 15_000;
    while (served.requests.length === 0 && Date.now() < deadline) await new Promise(resolve => setTimeout(resolve, 50));
    expect(served.requests).toHaveLength(1);
    expect(served.requests[0]).not.toHaveProperty("serverAuthUser");
  });
});
