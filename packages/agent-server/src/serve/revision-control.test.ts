// Real HTTP transport with a deterministic controller double, not durable activation/worker proof.
import { createHash, randomUUID } from "node:crypto";
import { connect } from "node:net";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { FrontServer } from "./front-server.js";
import { startRevisionControlServer } from "./revision-control.js";

// Structural contracts keep the tests-only predecessor collectable without new product exports.
type Runtime = { deploymentId: string; revision: number; runtimeId: string; incarnation: string };
type Activation = { operationId: string; runtime: Runtime; expectedAdmissionGeneration: number };
type State = { protocol: 1; phase: "prepared" | "active" | "ownership-lost"; runtime: Runtime; operationId?: string; committedAdmissionGeneration?: number };
type Receipt = State & { phase: "active"; operationId: string; committedAdmissionGeneration: number };
type ControlOptions = {
  host: string; port: number; tokenDigest: string;
  ready(): Promise<State & { phase: "prepared" }>;
  activate(request: Activation): Promise<Receipt>;
  state(): Promise<State>;
};

// Rebound from the explicit ordinary-front BASE driver; assertions below are unchanged.
async function listen(options: ControlOptions): Promise<FrontServer> {
  return startRevisionControlServer(options);
}

const cleanups: Array<() => Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
async function fixture() {
  const token = randomUUID();
  const digest = `sha256:${createHash("sha256").update(token).digest("hex")}`;
  const runtime: Runtime = { deploymentId: "fixture-deployment", revision: 2, runtimeId: "candidate", incarnation: "boot-2" };
  const request: Activation = { operationId: "replace-2", runtime, expectedAdmissionGeneration: 3 };
  const prepared = { protocol: 1, phase: "prepared", runtime } as const;
  const receipt: Receipt = { protocol: 1, phase: "active", runtime, operationId: request.operationId, committedAdmissionGeneration: 4 };
  let current: State = prepared;
  const startWorker = vi.fn();
  const ready = vi.fn(async () => prepared);
  const state = vi.fn(async () => current);
  const activate = vi.fn(async (given: Activation) => {
    if (current.phase === "ownership-lost" || given.operationId !== request.operationId ||
        given.expectedAdmissionGeneration !== request.expectedAdmissionGeneration ||
        Object.entries(runtime).some(([key, value]) => given.runtime[key as keyof Runtime] !== value)) {
      throw new Error(`fixture conflict must not disclose ${token}`);
    }
    if (current.phase !== "active") startWorker();
    current = receipt;
    return receipt;
  });
  const options: ControlOptions = { host: "127.0.0.1", port: 0, tokenDigest: digest, ready, state, activate };
  const server = await listen(options);
  cleanups.push(() => server.close(50));
  const url = `http://127.0.0.1:${server.port}`;
  const auth = { authorization: `Bearer ${token}` };
  const get = (path: string, headers: Record<string, string> = auth) => fetch(url + path, { headers });
  const post = (body = JSON.stringify(request), headers: Record<string, string> = auth, method = "POST") =>
    fetch(url + "/revision/activate", { method, headers: { "content-type": "application/json", ...headers }, body: method === "GET" ? undefined : body });
  return { server, url, token, digest, runtime, request, prepared, receipt, ready, state, activate, startWorker, get, post,
    supersede: () => { current = { protocol: 1, phase: "ownership-lost", runtime }; } };
}

describe("candidate revision control transport", () => {
  it("prepared control readiness starts no worker or application route", async () => {
    const f = await fixture();
    const ready = await f.get("/revision/ready");
    expect(ready.status).toBe(200);
    expect(await ready.json()).toEqual(f.prepared);
    expect(ready.headers.get("cache-control")).toBe("no-store");
    expect(f.ready).toHaveBeenCalledTimes(1);
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.startWorker).not.toHaveBeenCalled();
    for (const path of ["/health", "/studio/v1/runs", "/docs"]) expect((await f.get(path)).status).toBe(404);
    expect((await f.get("/revision/ready", {})).status).toBe(401);
    expect((await f.get("/revision/state", {})).status).toBe(401);
    expect((await f.get("/revision/state")).status).toBe(200);
    expect(f.server.server.requestTimeout).toBeLessThanOrEqual(5_000);
    expect(f.server.server.headersTimeout).toBeLessThanOrEqual(5_000);
  });

  it("activation requires the deployment bearer and rejects the configured digest as bearer", async () => {
    const f = await fixture();
    for (const headers of [{}, { authorization: "Bearer invalid-fixture" }, { authorization: `Bearer ${f.digest}` }]) {
      expect((await f.post(undefined, headers)).status).toBe(401);
    }
    expect(f.activate).not.toHaveBeenCalled();
    const accepted = await f.post();
    expect(accepted.status).toBe(200);
    expect(await accepted.json()).toEqual(f.receipt);
    expect(f.activate).toHaveBeenCalledExactlyOnceWith(f.request);
    expect(f.startWorker).toHaveBeenCalledTimes(1);
  });

  it("control rejects browser-origin oversized and malformed activation requests", async () => {
    const f = await fixture();
    const auth = { authorization: `Bearer ${f.token}` };
    for (const origin of [f.url, "https://browser.invalid", "null", ""]) {
      expect((await f.post(undefined, { ...auth, origin })).status).toBe(403);
    }
    expect((await f.post("x".repeat(8_193))).status).toBe(413);
    for (const body of ["{", "null", "[]", "{}", JSON.stringify({ ...f.request, expectedAdmissionGeneration: -1 }),
      JSON.stringify({ ...f.request, expectedAdmissionGeneration: 1.5 }), JSON.stringify({ ...f.request, runtime: {} }),
      JSON.stringify({ ...f.request, runtime: { ...f.runtime, revision: 0 } }),
      JSON.stringify({ ...f.request, operationId: "" }), '{"__proto__":{"operationId":"replace-2"}}']) {
      expect((await f.post(body)).status).toBe(400);
    }
    expect((await f.post(undefined, { ...auth, "content-type": "text/plain" })).status).toBe(415);
    for (const method of ["PUT", "GET", "OPTIONS"]) expect((await f.post(undefined, auth, method)).status).toBe(405);
    expect(f.activate).not.toHaveBeenCalled();
    expect(f.startWorker).not.toHaveBeenCalled();
  });

  it("control state survives activation and returns the same current receipt on replay", async () => {
    const f = await fixture();
    expect(await (await f.get("/revision/state")).json()).toEqual(f.prepared);
    const replies = await Promise.all([f.post(), f.post()]);
    for (const reply of replies) {
      expect(reply.status).toBe(200);
      expect(await reply.json()).toEqual(f.receipt);
    }
    expect(await (await f.post()).json()).toEqual(f.receipt);
    expect(await (await f.get("/revision/state")).json()).toEqual(f.receipt);
    expect(f.activate).toHaveBeenCalledTimes(3); // Every replay reaches the authority; no transport memoization.
    expect(f.startWorker).toHaveBeenCalledTimes(1);
    for (const request of [{ ...f.request, operationId: "different" }, { ...f.request, expectedAdmissionGeneration: 4 },
      { ...f.request, runtime: { ...f.runtime, incarnation: "another-boot" } }]) {
      const refused = await f.post(JSON.stringify(request));
      expect(refused.status).toBe(409);
      expect(await refused.text()).not.toContain(f.token);
    }
    f.supersede();
    expect((await f.post()).status).toBe(409);
    expect(await (await f.get("/revision/state")).json()).toEqual({ protocol: 1, phase: "ownership-lost", runtime: f.runtime });
    expect(f.startWorker).toHaveBeenCalledTimes(1);
    const socket = connect(f.server.port, "127.0.0.1");
    cleanups.push(async () => { socket.destroy(); });
    await new Promise<void>((resolve, reject) => { socket.once("connect", resolve); socket.once("error", reject); });
    socket.write("POST /revision/activate HTTP/1.1\r\n");
    await f.server.close(20);
    await f.server.close(20);
    expect(f.server.server.listening).toBe(false);
  });
});

describe("candidate revision control bind policy", () => {
  it("refuses to listen on any host other than 127.0.0.1", async () => {
    const digest = `sha256:${createHash("sha256").update(randomUUID()).digest("hex")}`;
    const never = () => { throw new Error("controller must not be called"); };
    for (const host of ["0.0.0.0", "::", "localhost", "::1", "192.0.2.1"]) {
      await expect(listen({ host, port: 0, tokenDigest: digest, ready: never, activate: never, state: never } as unknown as ControlOptions))
        .rejects.toThrow(/127\.0\.0\.1/);
    }
  });
});

// Row 41 R03: the real managed controller and SQLite authority behind the transport; serving lifecycle stubbed.
describe("row41 R03 read-only control state", () => {
  it("GET state never calls activate and unknown does not alter cached receipt", async () => {
    const { mkdir, mkdtemp, rm } = await import("node:fs/promises");
    const path = (await import("node:path")).default;
    const { fileURLToPath } = await import("node:url");
    const { DatabaseSync } = await import("node:sqlite");
    const { StudioDevStore } = await import("@omega/studio");
    const serving = await import("./agent-server.js");
    const revisions = await import("./agent-server-revision.js");
    const { prepareManagedRevisionServer } = await import("./managed-revision-server.js");
    const { mintRevisionControlCredential, revisionControlDigest } = await import("./token.js");
    const scratch = fileURLToPath(new URL("../../.omega", import.meta.url));
    await mkdir(scratch, { recursive: true });
    const root = await mkdtemp(path.join(scratch, "r03-state-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const storePath = path.join(root, "studio.sqlite");
    const store = await StudioDevStore.open({ location: storePath });
    cleanups.push(async () => store.close());
    const start = vi.spyOn(serving, "startAgentServer").mockImplementation(async () => ({ close: async () => undefined }) as never);
    const prepare = vi.spyOn(revisions, "prepareAgentServerRevision");
    cleanups.push(async () => { start.mockRestore(); prepare.mockRestore(); });
    const credential = mintRevisionControlCredential();
    const managed = prepareManagedRevisionServer({ projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)), storePath,
      host: "127.0.0.1", port: 0, token: "r03-state-fixture", getuid: () => 1000, revisionMode: "bootstrap", revisionControlPort: 0, revisionAdmissionGeneration: 0,
      env: { OMEGA_DEPLOY_NAME: "r03-state", OMEGA_DEPLOY_REVISION: "1", OMEGA_REVISION_CONTROL_DIGEST: revisionControlDigest(credential) } });
    cleanups.push(() => managed.close());
    const ready = await managed.ready();
    expect(ready.phase).toBe("active");
    const prepared = prepare.mock.results[0]!.value as ReturnType<typeof revisions.prepareAgentServerRevision>;
    const activate = vi.spyOn(prepared, "activate");
    const state = () => fetch(`http://127.0.0.1:${ready.controlPort}/revision/state`, { headers: { authorization: `Bearer ${credential}` } });
    const first = await state();
    expect(first.status).toBe(200);
    const receipt = await first.json();
    expect(receipt).toMatchObject({ phase: "active", operationId: expect.stringMatching(/^bootstrap-/), committedAdmissionGeneration: 1 });
    expect(await (await state()).json()).toEqual(receipt);
    expect(activate).not.toHaveBeenCalled();
    // An unreadable store is unknown: the read fails without poisoning the cached committed receipt.
    const unreadable = vi.spyOn(DatabaseSync.prototype, "prepare").mockImplementation(() => { throw new Error("database is locked"); });
    let refused: Response;
    try { refused = await state(); } finally { unreadable.mockRestore(); }
    expect(refused.status).toBeGreaterThanOrEqual(500);
    await refused.arrayBuffer();
    expect(await (await state()).json()).toEqual(receipt);
    expect(activate).not.toHaveBeenCalled();
    // A definitive supersession is reported with the historical receipt fields, still without activation.
    const runtime = receipt.runtime;
    const next = { ...runtime, runtimeId: "next", incarnation: "next-boot" };
    store.revisionOwnership.register(next, 60_000);
    store.revisionOwnership.activate(next, 1, 1, undefined, { operationId: "k-next", expectedOwner: runtime });
    expect(await (await state()).json()).toEqual({ ...receipt, phase: "ownership-lost" });
    expect(activate).not.toHaveBeenCalled();
  });
});
