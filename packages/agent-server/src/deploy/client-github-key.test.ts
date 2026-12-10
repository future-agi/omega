import { describe, expect, it } from "vitest";
import { DeploymentClient } from "./client.js";

// Deterministic fixtures only: a fake fetch answering the GitHub source and preview routes. No network.
const BASE = "https://cp.example/omega";
const ID = "dep-0123456789abcdef";
const SOURCE = `${BASE}/workspace/deployments/${ID}/source/github`;
const PREVIEW = `${BASE}/workspace/deployments/${ID}/previews/7`;
const UUID = "[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}";

type GithubOptions = { id?: string; pr?: number; method?: "GET" | "PUT" | "DELETE"; body?: unknown; idempotencyKey?: string };
type GithubClient = DeploymentClient & { github(resource: "source" | "previews", options?: GithubOptions): Promise<unknown> };

function recorder() {
  const calls: { url: string; init: RequestInit }[] = [];
  const fetch = async (url: string, init: RequestInit) => { calls.push({ url, init }); return new Response(JSON.stringify({ connected: true }), { status: 200, headers: { "content-type": "application/json" } }); };
  return { calls, client: new DeploymentClient({ baseUrl: BASE, token: "test-token-for-the-control-plane", fetch }) as GithubClient };
}
const key = (call: { init: RequestInit } | undefined) => new Headers(call?.init.headers).get("idempotency-key");

describe("DeploymentClient.github idempotency key", () => {
  it("makes its own omega-github key for a change when none is supplied", async () => {
    const { calls, client } = recorder();
    await client.github("source", { id: ID, method: "PUT", body: { repo: "acme/widget" } });
    expect(key(calls[0])).toMatch(new RegExp(`^omega-github-${UUID}$`));
  });
  it.each([["source", SOURCE, undefined], ["previews", PREVIEW, 7]] as const)("sends a supplied key unchanged on a %s DELETE", async (resource, url, pr) => {
    const { calls, client } = recorder();
    await client.github(resource, { id: ID, method: "DELETE", idempotencyKey: "retry-0001", ...(pr === undefined ? {} : { pr }) });
    expect(calls).toHaveLength(1); expect(calls[0]?.url).toBe(url); expect(key(calls[0])).toBe("retry-0001");
  });
  it("sends a supplied key on a PUT", async () => {
    const { calls, client } = recorder();
    await client.github("source", { id: ID, method: "PUT", body: {}, idempotencyKey: "retry-0002" });
    expect(key(calls[0])).toBe("retry-0002");
  });
  it.each(["", " edge", "edge ", "x".repeat(257), "tab\there", "line\nbreak", "café"])("refuses the key %j before any request", async (bad) => {
    const { calls, client } = recorder();
    await expect(client.github("source", { id: ID, method: "DELETE", idempotencyKey: bad })).rejects.toThrow(/Idempotency-Key/);
    expect(calls).toHaveLength(0);
  });
  it("refuses a key that is not a string before any request", async () => {
    const { calls, client } = recorder();
    await expect(client.github("source", { id: ID, method: "DELETE", idempotencyKey: 7 as unknown as string })).rejects.toThrow(/Idempotency-Key/);
    expect(calls).toHaveLength(0);
  });
  it("refuses a supplied key on a GET before any request", async () => {
    const { calls, client } = recorder();
    await expect(client.github("source", { id: ID, idempotencyKey: "retry-0003" })).rejects.toThrow(/Idempotency-Key/);
    expect(calls).toHaveLength(0);
  });
  it("sends no key on a GET without one", async () => {
    const { calls, client } = recorder();
    await client.github("source", { id: ID });
    expect(key(calls[0])).toBeNull();
  });
  it("reads the key as an own property only", async () => {
    const { calls, client } = recorder();
    const options = Object.create({ idempotencyKey: "inherited-key" }) as GithubOptions;
    Object.assign(options, { id: ID, method: "DELETE" });
    await client.github("source", options);
    expect(key(calls[0])).toMatch(/^omega-github-/);
  });
});
