// The pre-body admission handshake, with revision overlap on (the default; OMEGA_DEPLOY_REVISION_OVERLAP=0 turns it off). The front issues a private admission
// ticket (in-process, in one IMMEDIATE transaction proving current admission) before any fresh-work body is forwarded, sends it
// to Studio in the private x-omega-admission-ticket header (a caller's copy is stripped), and settles it from Studio's answer.
// A held ticket blocks the admission CAS; an unanswered one stays pending, never retried. Two connections on one SQLite file.
import { createHash } from "node:crypto";
import { mkdtemp, rm } from "node:fs/promises";
import { Agent, createServer, request, type IncomingHttpHeaders, type IncomingMessage, type ServerResponse } from "node:http";
import { connect, createServer as createTcpServer, type AddressInfo, type Socket } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import * as studio from "@omega/studio";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startFrontServer } from "./front-server.js";
import { ServeOriginPolicy } from "./origin-policy.js";

const staging = () => import("./revision-staging.js") as Promise<Record<string, any>>;
const tickets = studio as unknown as Record<string, any>;
const TOKEN = "fixture-only-handshake-bearer", PRIVATE = "fixture-only-private-token";
const cleanups: Array<() => unknown> = [];
afterEach(async () => {
  vi.unstubAllEnvs();
  vi.unstubAllGlobals();
  for (const close of cleanups.splice(0).reverse()) await close();
});
const runtime = (revision: number) => ({ deploymentId: "dep-1", revision, runtimeId: `runtime-${revision}`, incarnation: `boot-${revision}` });
const sleep = (ms: number) => new Promise((resolve) => setTimeout(resolve, ms));

type Mode = (req: IncomingMessage, res: ServerResponse, body: string) => void;
/** `extra`: further front options (a managed revision's stop signal and hold bound), passed through as given. */
async function setup(overlap = true, extra: {} = {}) {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-revision-handshake-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, "studio.sqlite");
  const [store, peer] = [await studio.StudioDevStore.open({ location: file }), await studio.StudioDevStore.open({ location: file })];
  cleanups.push(() => { peer.close(); store.close(); });
  store.revisionOwnership.register(runtime(1), 60_000);
  store.revisionOwnership.activate(runtime(1), 0, 1);
  vi.stubEnv("OMEGA_DEPLOY_REVISION_OVERLAP", overlap ? "1" : "0"); // unset is on now: the off arm names =0
  const drain = { on: false };
  const seen: Array<{ ticket: string | undefined; body: string }> = [];
  let mode: Mode = (_req, res) => { res.writeHead(202, { "content-type": "application/json", location: "/studio/v1/runs/run-1" }); res.end('{"id":"run-1"}'); };
  const upstream = createServer((req, res) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      const body = Buffer.concat(chunks).toString("utf8");
      seen.push({ ticket: req.headers["x-omega-admission-ticket"] as string | undefined, body });
      mode(req, res, body);
    });
  });
  await new Promise<void>((resolve) => upstream.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise((resolve) => { upstream.closeAllConnections(); upstream.close(resolve); }));
  const wiring = await staging(); // absent before the handshake: the front then runs as today
  const admission = typeof wiring.serveAdmission === "function" ? wiring.serveAdmission(store, { identity: runtime(1) }) : undefined;
  const front = await startFrontServer({
    host: "127.0.0.1", port: 0, tokenDigest: `sha256:${createHash("sha256").update(TOKEN).digest("hex")}`,
    upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: PRIVATE },
    origins: new ServeOriginPolicy([]), studioPage: false, draining: () => drain.on, env: {},
    health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }), ...(admission === undefined ? {} : { admission }), ...extra
  });
  cleanups.push(() => front.close(100));
  const ticketRows = () => store.sqlite.prepare("SELECT request_id, state FROM studio_admission_tickets ORDER BY rowid").all();
  const cutover = () => peer.revisionOwnership.activate(runtime(2), 1, 1, 60_000);
  return { store, peer, seen, front, ticketRows, cutover, drain, setMode: (next: Mode) => { mode = next; } };
}
/** POST /studio/v1/runs; `body` may be written in parts by the caller through `write`. */
function post(port: number, headers: Record<string, string> = {}, body = '{"input":{}}', hold = false) {
  const req = request({ host: "127.0.0.1", port, method: "POST", path: "/studio/v1/runs",
    headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", prefer: "respond-async", ...headers } });
  const answer = new Promise<{ status: number; text: string }>((resolve) => {
    req.on("response", (res) => { let text = ""; res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, text })); });
    req.on("error", () => resolve({ status: 0, text: "" }));
  });
  if (hold) req.write(body.slice(0, 5)); else req.end(body);
  return { answer, finish: () => req.end(body.slice(5)) };
}

describe("pre-body admission handshake", () => {
  it("a caller-supplied ticket header is stripped", async () => {
    const f = await setup();
    const { status } = await post(f.front.port, { "x-omega-admission-ticket": "forged-by-caller" }).answer;
    expect(status).toBe(202);
    expect(f.seen).toHaveLength(1);
    expect(f.seen[0]!.ticket).not.toBe("forged-by-caller");
    expect(f.ticketRows()).toEqual([{ request_id: f.seen[0]!.ticket, state: "consumed" }]);
    // The Core strip list is exactly the ticket header, and the capability is present only with the handshake wired.
    expect(tickets.REVISION_STRIP_HEADERS).toEqual(["x-omega-admission-ticket"]);
    expect(await tickets.revisionCorePort(f.store).capability()).toMatchObject({ present: true, store: { kind: "sqlite" } });
  });

  it("non-replayable POST racing CAS is held before body forwarding, never retried after uncertain acceptance", async () => {
    const f = await setup();
    expect(tickets.closeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1", expectedGeneration: 1, oldRuntime: runtime(1) })).toMatchObject({ closed: true });
    const held = post(f.front.port);
    await sleep(300);
    expect(f.seen).toHaveLength(0); // held at the front: no body reached Studio while the switch holds its barrier
    expect(tickets.releaseRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1" })).toBe(true);
    expect((await held.answer).status).toBe(202);
    expect(f.seen).toHaveLength(1);
    // Uncertain acceptance: Studio read the body and the connection died. One forward, a 502, and the ticket stays pending.
    f.setMode((_req, res) => { res.socket?.destroy(); });
    expect((await post(f.front.port).answer).status).toBe(502);
    await sleep(300);
    expect(f.seen).toHaveLength(2);
    expect(f.ticketRows()[1]).toMatchObject({ state: "pending" });
    expect(() => f.cutover()).toThrow(/tickets/);
  });

  it("body forwarding after old ticket issuance blocks CAS until reservation or confirmed cancellation", async () => {
    const f = await setup();
    let answer!: () => void;
    f.setMode((_req, res) => { answer = () => { res.writeHead(202, { location: "/studio/v1/runs/run-1" }); res.end("{}"); }; });
    const started = post(f.front.port);
    while (f.seen.length === 0) await sleep(10);
    expect(() => f.cutover()).toThrow(/tickets/); // forwarded, not yet reserved: the CAS waits
    answer();
    expect((await started.answer).status).toBe(202);
    expect(f.ticketRows()).toEqual([{ request_id: f.seen[0]!.ticket, state: "consumed" }]);
    f.setMode((_req, res) => { res.writeHead(409, { "content-type": "application/json" }); res.end('{"error":{"code":"thread_busy"}}'); });
    expect((await post(f.front.port).answer).status).toBe(409);
    expect(f.ticketRows()[1]).toMatchObject({ state: "cancelled" }); // Studio refused it: confirmed cancellation
    expect(f.cutover()).toBe(2);
  });

  it("slow pending body aborts switch without dropping the body", async () => {
    const f = await setup();
    const slow = post(f.front.port, {}, '{"input":{"slow":true}}', true);
    await sleep(200);
    expect(f.ticketRows()).toEqual([{ request_id: expect.any(String), state: "pending" }]);
    expect(tickets.closeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1", expectedGeneration: 1, oldRuntime: runtime(1) })).toMatchObject({ closed: true, pendingTickets: 1 });
    expect(tickets.completeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1" })).toEqual({ state: "waiting", pendingTickets: 1 });
    f.peer.sqlite.prepare("UPDATE studio_revision_barrier SET deadline_at = 0").run();
    expect(tickets.completeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1" })).toEqual({ state: "aborted", pendingTickets: 1 });
    slow.finish();
    expect((await slow.answer).status).toBe(202);
    expect(f.seen).toEqual([{ ticket: expect.any(String), body: '{"input":{"slow":true}}' }]);
    expect(f.ticketRows()).toEqual([{ request_id: f.seen[0]!.ticket, state: "consumed" }]);
    expect(f.store.sqlite.prepare("SELECT generation FROM studio_admission").get()).toEqual({ generation: 1 });
  });

  it("(control) flag off: no ticket, no strip, and the capability is not present", async () => {
    const f = await setup(false);
    expect((await post(f.front.port, { "x-omega-admission-ticket": "caller-value" }).answer).status).toBe(202);
    expect(f.seen[0]!.ticket).toBe("caller-value");
    expect(f.ticketRows()).toEqual([]);
    expect(await studio.revisionCorePort(f.store).capability()).toEqual({ present: false });
  });

  it("(review) a caller that leaves during the hold is issued no ticket", async () => {
    const f = await setup();
    tickets.closeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1", expectedGeneration: 1, oldRuntime: runtime(1) });
    const req = request({ host: "127.0.0.1", port: f.front.port, method: "POST", path: "/studio/v1/runs",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json" } });
    req.on("error", () => undefined);
    req.end('{"input":{}}');
    await sleep(200);
    req.destroy();
    await sleep(200);
    tickets.releaseRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1" });
    await sleep(300);
    expect(f.ticketRows()).toEqual([]);
    expect(f.seen).toHaveLength(0);
  });

  it("(review) a server that starts draining during the hold refuses and issues no ticket", async () => {
    const f = await setup();
    tickets.closeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1", expectedGeneration: 1, oldRuntime: runtime(1) });
    const held = post(f.front.port);
    await sleep(200);
    f.drain.on = true;
    expect(await held.answer).toMatchObject({ status: 503, text: expect.stringContaining("server_closing") });
    tickets.releaseRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1" });
    expect(f.ticketRows()).toEqual([]);
  });

  /** A run start whose body is only begun (held): resolves with the refusal's status, headers and text, the body never finished. */
  function startHeld(port: number) {
    const req = request({ host: "127.0.0.1", port, method: "POST", path: "/studio/v1/runs",
      headers: { authorization: `Bearer ${TOKEN}`, "content-type": "application/json", prefer: "respond-async" } });
    const answer = new Promise<{ status: number; headers: IncomingHttpHeaders; text: string }>((resolve, reject) => {
      req.on("response", (res) => { let text = ""; res.on("data", (c) => { text += c; }); res.on("end", () => resolve({ status: res.statusCode ?? 0, headers: res.headers, text })); });
      req.on("error", reject);
    });
    req.write('{"inp');
    return { answer, abandon: () => req.destroy() };
  }

  it("a managed revision that is draining refuses a run start at once and closes the connection, before reading the body or taking a ticket", async () => {
    const f = await setup();
    f.drain.on = true;
    const held = startHeld(f.front.port); // the body is never finished: the refusal cannot have waited for it
    const refusal = await held.answer;
    held.abandon();
    expect(refusal.status).toBe(503);
    expect(refusal.headers["retry-after"]).toBe("0");
    expect(String(refusal.headers.connection).toLowerCase()).toBe("close");
    expect(JSON.parse(refusal.text)).toMatchObject({ error: { code: "server_closing" } });
    expect(f.ticketRows()).toEqual([]);
    expect(f.seen).toHaveLength(0);
  });

  it("a revision that starts draining while a run start waits at the barrier also refuses it with an immediate retry and a closed connection", async () => {
    const f = await setup();
    tickets.closeRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1", expectedGeneration: 1, oldRuntime: runtime(1) });
    const held = startHeld(f.front.port);
    await sleep(200);
    f.drain.on = true;
    const refusal = await held.answer;
    held.abandon();
    expect(refusal.status).toBe(503);
    expect(refusal.headers["retry-after"]).toBe("0");
    expect(String(refusal.headers.connection).toLowerCase()).toBe("close");
    tickets.releaseRevisionBarrier(f.peer.sqlite, { deploymentId: "dep-1", switchId: "switch-1" });
    expect(f.ticketRows()).toEqual([]);
  });

  it("(guard) a plain server shutting down, with no successor to retry against, keeps Retry-After: 5 and does not force the connection closed", async () => {
    const f = await setup(false);
    f.drain.on = true;
    const held = startHeld(f.front.port);
    const refusal = await held.answer;
    held.abandon();
    expect(refusal.status).toBe(503);
    expect(refusal.headers["retry-after"]).toBe("5");
    expect(String(refusal.headers.connection ?? "").toLowerCase()).not.toBe("close");
    expect(JSON.parse(refusal.text)).toMatchObject({ error: { code: "server_closing" } });
  });

  it("a run start through the default client succeeds on the replacement when it meets the draining revision on a pooled connection", async () => {
    // Two fronts stand for the old and the new revision. One TCP port owner sends each NEW connection to whichever front is current,
    // as a deployment's published port does; a connection opened earlier stays with the front it was opened to.
    const [oldRev, newRev] = [await setup(), await setup()];
    let current = oldRev.front.port;
    const sockets = new Set<Socket>();
    let accepted = 0;
    const owner = createTcpServer((client) => {
      accepted++;
      const upstream = connect({ host: "127.0.0.1", port: current });
      sockets.add(client); sockets.add(upstream);
      client.pipe(upstream); upstream.pipe(client);
      client.on("error", () => upstream.destroy()); upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy()); upstream.on("close", () => client.destroy());
    });
    await new Promise<void>((resolve) => owner.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); owner.close(() => resolve(undefined)); }));
    // The default client calls the global fetch; this one keeps one connection pooled (keep-alive), as a long-lived client's does.
    const pool = new Agent({ keepAlive: true, maxSockets: 1 });
    cleanups.push(() => pool.destroy());
    vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
      const req = request(input, { agent: pool, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers)) }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0, headers: res.headers as Record<string, string> })));
      });
      req.on("error", (cause) => reject(Object.assign(new TypeError("fetch failed"), { cause })));
      req.end(typeof init.body === "string" ? init.body : undefined);
    }));
    const client = new StudioClient({ baseUrl: `http://127.0.0.1:${(owner.address() as AddressInfo).port}`, token: TOKEN });
    await expect(client.send("POST", "/studio/v1/runs", { input: {} })).resolves.toEqual({ id: "run-1" }); // opens the pooled connection to the old revision
    expect(oldRev.seen).toHaveLength(1);
    expect(accepted).toBe(1);
    // Cutover: the old revision drains and the port now leads to the replacement.
    oldRev.drain.on = true;
    current = newRev.front.port;
    await expect(client.send("POST", "/studio/v1/runs", { input: {} })).resolves.toEqual({ id: "run-1" });
    expect(oldRev.seen).toHaveLength(1); // the refused start reached nothing behind the old revision
    expect(newRev.seen).toHaveLength(1);
    expect(accepted).toBe(2); // the refused attempt's connection was closed, so the retry opened a new one
  });

  // A managed revision loses admission (its successor's CAS) before the deployment's port leads to the successor: the front is
  // retargeted next, and only then is the old revision stopped. A run start arriving in that window is held, body unread, until
  // the old revision stops; refused then, its immediate retry reaches the successor.
  it("a run start that meets a revision which lost admission before it stops is held, and refused with an immediate retry once it stops", async () => {
    const stop = { on: false };
    const f = await setup(true, { stopping: () => stop.on, closingHoldMs: 10_000 });
    f.cutover(); // the successor took admission: this revision's tickets are refused from here on
    f.drain.on = true; // as the managed runtime's lost-admission hook sets it
    const held = startHeld(f.front.port);
    let answered = false;
    void held.answer.then(() => { answered = true; }, () => { answered = true; });
    await sleep(400);
    expect(answered).toBe(false);
    stop.on = true; // the front was retargeted, and the old revision is being stopped
    const started = Date.now();
    const refusal = await held.answer;
    held.abandon();
    expect(Date.now() - started).toBeLessThan(1_000);
    expect(refusal.status).toBe(503);
    expect(refusal.headers["retry-after"]).toBe("0");
    expect(String(refusal.headers.connection).toLowerCase()).toBe("close");
    expect(JSON.parse(refusal.text)).toMatchObject({ error: { code: "server_closing" } });
    expect(f.ticketRows()).toEqual([]);
    expect(f.seen).toHaveLength(0);
  });

  it("a held run start is refused with Retry-After: 5 when the revision does not stop within the hold bound, and never hangs", async () => {
    const f = await setup(true, { stopping: () => false, closingHoldMs: 500 });
    f.cutover();
    f.drain.on = true;
    const started = Date.now();
    const held = startHeld(f.front.port);
    const refusal = await held.answer;
    held.abandon();
    const waited = Date.now() - started;
    expect(waited).toBeGreaterThanOrEqual(450);
    expect(waited).toBeLessThan(3_000);
    expect(refusal.status).toBe(503);
    expect(refusal.headers["retry-after"]).toBe("5");
    expect(JSON.parse(refusal.text)).toMatchObject({ error: { code: "server_closing" } });
    expect(f.ticketRows()).toEqual([]);
    expect(f.seen).toHaveLength(0);
  });

  it("a run start in the window before the port leads to the successor succeeds on the successor through the default client, in one retry", async () => {
    const stop = { on: false };
    const [oldRev, newRev] = [await setup(true, { stopping: () => stop.on, closingHoldMs: 10_000 }), await setup()];
    let current = oldRev.front.port;
    const sockets = new Set<Socket>();
    let accepted = 0;
    const owner = createTcpServer((client) => {
      accepted++;
      const upstream = connect({ host: "127.0.0.1", port: current });
      sockets.add(client); sockets.add(upstream);
      client.pipe(upstream); upstream.pipe(client);
      client.on("error", () => upstream.destroy()); upstream.on("error", () => client.destroy());
      client.on("close", () => upstream.destroy()); upstream.on("close", () => client.destroy());
    });
    await new Promise<void>((resolve) => owner.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise((resolve) => { for (const socket of sockets) socket.destroy(); owner.close(() => resolve(undefined)); }));
    let sent = 0;
    vi.stubGlobal("fetch", (input: string, init: RequestInit = {}) => new Promise<Response>((resolve, reject) => {
      sent++;
      // A new connection per request: in this window every new connection still leads to the old revision.
      const req = request(input, { agent: false, method: init.method ?? "GET", headers: Object.fromEntries(new Headers(init.headers)) }, (res) => {
        const chunks: Buffer[] = [];
        res.on("data", (chunk: Buffer) => chunks.push(chunk));
        res.on("end", () => resolve(new Response(Buffer.concat(chunks), { status: res.statusCode ?? 0, headers: res.headers as Record<string, string> })));
      });
      req.on("error", (cause) => reject(Object.assign(new TypeError("fetch failed"), { cause })));
      req.end(typeof init.body === "string" ? init.body : undefined);
    }));
    const client = new StudioClient({ baseUrl: `http://127.0.0.1:${(owner.address() as AddressInfo).port}`, token: TOKEN });
    // The successor took admission; the port still leads to the old revision until the front is retargeted.
    oldRev.cutover();
    oldRev.drain.on = true;
    const start = client.send("POST", "/studio/v1/runs", { input: {} });
    await sleep(300);
    current = newRev.front.port; // the front is retargeted...
    await sleep(50);
    stop.on = true; // ...and only then is the old revision stopped
    await expect(start).resolves.toEqual({ id: "run-1" });
    expect(oldRev.seen).toHaveLength(0);
    expect(newRev.seen).toHaveLength(1);
    expect(sent).toBe(2); // the held attempt, refused once the old revision stopped, and one retry on the successor
    expect(accepted).toBe(2);
  });
});
