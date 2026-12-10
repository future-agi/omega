// A provider file id comes from the app's own code and does not arrive in a request body. Each stored-payload write path below refuses a request
// that carries providerFileId (either spelling) at depth with 400 and no state change: LangGraph assistants, threads and store items,
// the Studio keyed store, and /v1/memories. Real startAgentServer on the serve fixture; the read-back proves nothing was stored.
import { cp, mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryMemoryStore } from "@omega/core";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-file-id-write-refusal-token-000000000";
const FILE = "file_secret_from_another_account";
const CODE = "provider_file_id_not_allowed";
const MESSAGE = "Content parts from a request cannot carry providerFileId.";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

async function serve(extra: Partial<AgentServerOptions> = {}) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "file-id-write-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra });
  cleanups.push(() => server.close());
  const call = async (method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { authorization: `Bearer ${TOKEN}`, "x-api-key": TOKEN, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  return { call };
}
const refused = (answer: { status: number; text: string; json: any }) => {
  expect(answer.status, answer.text).toBe(400);
  expect(answer.text).toContain(MESSAGE);
  expect(answer.text).not.toContain(FILE);
};
/** The LangGraph wire maps every 400 to its own {detail} body: the status is the refusal, and the id is not echoed. */
const wireRefused = (answer: { status: number; text: string }) => { expect(answer.status, answer.text).toBe(400); expect(answer.text).not.toContain(FILE); };
const KEYS = ["providerFileId", "provider_file_id"] as const;
const ITEMS = "/studio/v1/store/items";
const itemUrl = (route: string, namespace: string[], key: string) => `${route}?${new URLSearchParams({ namespace: route === ITEMS ? JSON.stringify(namespace) : namespace.join("."), key })}`;

describe.each(KEYS)("write refusal, key %s", (key) => {
  it("G3 store items: PUT /studio/v1/store/items refuses and stores nothing", async () => {
    const { call } = await serve();
    const answer = await call("PUT", ITEMS, { namespace: ["people", "reader"], key: "k", value: { note: { deep: [{ [key]: FILE }] } } });
    refused(answer);
    expect(answer.json.error.code).toBe(CODE);
    expect((await call("GET", itemUrl(ITEMS, ["people", "reader"], "k"))).status).toBe(404);
  });

  it("G3 store items: LangGraph PUT /store/items refuses and stores nothing", async () => {
    const { call } = await serve();
    wireRefused(await call("PUT", "/store/items", { namespace: ["people", "reader"], key: "k", value: { note: [{ [key]: FILE }] } }));
    expect((await call("GET", itemUrl(ITEMS, ["people", "reader"], "k"))).status).toBe(404);
  });

  it("G2 assistants: LangGraph POST /assistants and PATCH refuse with providerFileId in config, context and metadata", async () => {
    const { call } = await serve();
    for (const where of [{ config: { configurable: { note: { [key]: FILE } } } }, { context: { a: [{ [key]: FILE }] } }, { metadata: { a: { [key]: FILE } } }]) {
      wireRefused(await call("POST", "/assistants", { graph_id: "greet", name: "Fast", ...where }));
    }
    const made = await call("POST", "/assistants", { graph_id: "greet", name: "Fast" });
    expect(made.status).toBe(200);
    for (const where of [{ config: { configurable: { note: { [key]: FILE } } } }, { metadata: { a: { [key]: FILE } } }]) {
      wireRefused(await call("PATCH", `/assistants/${made.json.assistant_id}`, where));
    }
    expect((await call("GET", `/assistants/${made.json.assistant_id}`)).json.version).toBe(1);
    expect((await call("POST", "/assistants/search", {})).json.filter((item: any) => item.name === "Fast")).toHaveLength(1);
  });

  it("G4 threads: LangGraph POST /threads and PATCH refuse with providerFileId in metadata", async () => {
    const { call } = await serve();
    wireRefused(await call("POST", "/threads", { thread_id: "t-refused", metadata: { a: { [key]: FILE } } }));
    expect((await call("GET", "/threads/t-refused")).status).toBe(404);
    const made = await call("POST", "/threads", { thread_id: "t-kept", metadata: { a: 1 } });
    expect(made.status).toBe(200);
    wireRefused(await call("PATCH", "/threads/t-kept", { metadata: { a: { [key]: FILE } } }));
    expect((await call("GET", "/threads/t-kept")).json.metadata).toEqual({ a: 1 });
  });

  it("G5 /v1/memories: POST with providerFileId in metadata refuses and stores nothing; the same request without it succeeds", async () => {
    const store = new InMemoryMemoryStore({ tenancy: "multi-tenant" });
    const { call } = await serve({ omegaMemoryStore: store });
    const answer = await call("POST", "/v1/memories", { text: "green bicycle", user_id: "alice", metadata: { a: { [key]: FILE } } });
    refused(answer);
    expect(answer.json.error.code).toBe(CODE);
    const listed = await call("POST", "/v1/memories/search", { query: "bicycle", user_id: "alice" });
    expect(listed.json.results ?? listed.json).toHaveLength(0);
    expect((await call("POST", "/v1/memories", { text: "green bicycle", user_id: "alice", metadata: { a: 1 } })).status).toBe(200);
  });
});
