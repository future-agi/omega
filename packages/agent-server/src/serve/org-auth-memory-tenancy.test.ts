// Org-scoped auth (a store policy, or an auth handler function) over the host memory store the memories mount serves
// needs a store whose OWN tenancy is "multi-tenant": a single-org or undeclared store has no per-organization fence.
// Real startup; the refusal comes before the server listens.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { InMemoryMemoryStore, type MemoryStore } from "@omega/core";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle, type AgentServerOptions } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
let directory: string;
let sequence = 0;
const handles = new Set<AgentServerHandle>();
beforeAll(async () => { directory = await mkdtemp(path.join(tmpdir(), "omega-org-auth-mem-")); });
afterEach(async () => { for (const handle of handles) await handle.close(); handles.clear(); });
afterAll(async () => { await rm(directory, { recursive: true, force: true }); });

const storePolicy: NonNullable<AgentServerOptions["storePolicy"]> = () => ({ namespacePrefix: ["tenant"] });
const authenticate: NonNullable<AgentServerOptions["authenticate"]> = () => ({ kind: "user", id: "alice" });
const orgScoped = { authenticate, storePolicy } satisfies Partial<AgentServerOptions>;
const authHandlers = { auth: { "*": () => ({ allow: true }) } } satisfies Partial<AgentServerOptions>;

async function start(extra: Partial<AgentServerOptions> & { omegaMemoryStore?: MemoryStore | object | undefined }): Promise<AgentServerHandle> {
  const options = { projectPath: FIXTURE, port: 0, token: mintServeToken(), storePath: path.join(directory, `store-${++sequence}.sqlite`),
    env: { ...process.env, OMEGA_RUN_SOURCE: "check" }, ...extra } as AgentServerOptions;
  const handle = await startAgentServer(options);
  handles.add(handle);
  return handle;
}
const REFUSAL = /org-scoped auth.*multi-tenant.*tenancy: "multi-tenant"/su;

describe("serve refuses org-scoped auth over a memory store that is not multi-tenant", () => {
  it("refuses a store policy with a single-org omegaMemoryStore", async () => {
    await expect(start({ ...orgScoped, omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "single-org" }) })).rejects.toThrow(REFUSAL);
  });
  it("refuses auth handler functions with a single-org omegaMemoryStore", async () => {
    await expect(start({ ...authHandlers, omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "single-org" }) })).rejects.toThrow(REFUSAL);
  });
  it("refuses a store that does not name a tenancy of its own", async () => {
    const undeclared = new InMemoryMemoryStore({ tenancy: "multi-tenant" }) as unknown as Record<string, unknown>;
    delete undeclared.tenancy;
    expect(Object.hasOwn(undeclared, "tenancy")).toBe(false);
    await expect(start({ ...orgScoped, omegaMemoryStore: undeclared as unknown as MemoryStore })).rejects.toThrow(REFUSAL);
  });
  it("reads the own tenancy field, not one a prototype supplies", async () => {
    const inherited = Object.create(new InMemoryMemoryStore({ tenancy: "multi-tenant" })) as MemoryStore;
    expect(Object.hasOwn(inherited, "tenancy")).toBe(false);
    await expect(start({ ...orgScoped, omegaMemoryStore: inherited })).rejects.toThrow(REFUSAL);
  });
});

describe("serve still starts where the memory store is not org-scoped", () => {
  it("CONTROL: local serve (no auth) starts over a single-org store", async () => {
    expect((await start({ omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "single-org" }) })).url).toMatch(/^http/u);
  });
  it("CONTROL: authenticate alone, without a store policy or auth function, starts over a single-org store", async () => {
    expect((await start({ authenticate, omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "single-org" }) })).url).toMatch(/^http/u);
  });
  it("CONTROL: org-scoped auth with a multi-tenant store starts", async () => {
    expect((await start({ ...orgScoped, omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "multi-tenant" }) })).url).toMatch(/^http/u);
    expect((await start({ ...authHandlers, omegaMemoryStore: new InMemoryMemoryStore({ tenancy: "multi-tenant" }) })).url).toMatch(/^http/u);
  });
  it("CONTROL: org-scoped auth with no omegaMemoryStore starts, because serve builds and mounts no memory store then", async () => {
    expect((await start({ ...orgScoped })).url).toMatch(/^http/u);
    expect((await start({ ...orgScoped, omegaMemoryStore: undefined })).url).toMatch(/^http/u);
  });
});
