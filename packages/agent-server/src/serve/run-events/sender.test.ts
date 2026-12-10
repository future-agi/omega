// The run events sender against a loopback stand-in for the run events route: it posts each queued notice's stored
// bytes with the run events credential and the notice id as Idempotency-Key, marks a notice sent only on 202, stops
// for good on 400, 409 and 413, honours Retry-After, and retries everything else (another 2xx, 5xx, a refused
// connection) with the same id and the same bytes. Log lines carry a notice id and a code, never a body or a webhook.
// A notice's 72 hours are counted from when it is recorded (its created_at), which for an outcome recovered after the
// process died is later than when the runner ended (its run.ended_at).
import type { AgentWorkflow } from "@omega/core";
import { createHash, randomBytes, webcrypto } from "node:crypto";
import { vi } from "vitest";
import { mkdtemp, rm } from "node:fs/promises";
import { createServer, type IncomingMessage, type Server, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioDevStore } from "@omega/studio";
import { checkNoticeBytes } from "./notice-contract.fixture.js";
import { ServeRunEventsSender } from "./sender.js";

const WEBHOOK = "https://hooks.example.com/run-done";
const CONTEXT_VALUE = "context-value-never-logged";

interface Seen { readonly at: number; readonly headers: IncomingMessage["headers"]; readonly body: Buffer }
type Answer = { readonly status: number; readonly headers?: Record<string, string>; readonly body?: string } | "hang-up";

/** A stand-in route: answers from a script (the last answer repeats) and records every request. */
async function stub(script: Answer[]): Promise<{ url: string; seen: Seen[]; close(): Promise<void> }> {
  const seen: Seen[] = [];
  let next = 0;
  const server: Server = createServer((req: IncomingMessage, res: ServerResponse) => {
    const chunks: Buffer[] = [];
    req.on("data", (chunk: Buffer) => chunks.push(chunk));
    req.on("end", () => {
      seen.push({ at: Date.now(), headers: req.headers, body: Buffer.concat(chunks) });
      const answer = script[Math.min(next++, script.length - 1)]!;
      if (answer === "hang-up") { req.socket.destroy(); return; }
      res.writeHead(answer.status, { "content-type": "application/json", ...(answer.headers ?? {}) });
      res.end(answer.body ?? "");
    });
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const { port } = server.address() as AddressInfo;
  return {
    url: `http://127.0.0.1:${port}/deploy-telemetry/v1/dep-0123456789abcdef/run-events`, seen,
    close: () => new Promise<void>((resolve) => { server.closeAllConnections(); server.close(() => resolve()); })
  };
}

const accepted = (webhook = "targeted") => ({ status: 202, body: JSON.stringify({ event_id: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", duplicate: false, webhook }) });
const refusedWith = (status: number, code: string) => ({ status, body: JSON.stringify({ error: { code, message: "refused", field: "run.webhook" } }) });

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function storeWithNotice(direct = false): Promise<{ store: StudioDevStore; noticeId: string; body: string }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-run-events-sender-"));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "production", revision: 2, ...(direct ? { directOrigins: [new URL(WEBHOOK).origin] } : {}) } });
  cleanups.push(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
  store.policies.setWebhook("run_1", { webhook: WEBHOOK, webhookContext: { note: CONTEXT_VALUE } });
  const owner = { pid: process.pid, server: "sender-test", attempt: "attempt_1" };
  store.index.start({
    id: "run_1", workflowId: "flow", traceId: "", executionId: "run_1", createdAt: "2026-10-13T00:00:00.000Z", startedAt: "2026-10-13T00:00:00.100Z",
    workflow: { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] }, input: { input: "hi" }, steps: [], checkpoints: []
  }, owner);
  store.index.settle("run_1", owner, "succeeded", { steps: [], checkpoints: [], at: new Date().toISOString() });
  const [row] = store.notices.forRun("run_1");
  return { store, noticeId: row!.noticeId, body: row!.body };
}

function sender(store: StudioDevStore, url: string, lines: string[]): ServeRunEventsSender {
  const running = new ServeRunEventsSender({
    notices: store.notices, credential: { url, keyId: "test-key-id", secret: "test-secret" },
    retry: { firstMs: 30, maxMs: 120 }, pollMs: 20, log: (line) => lines.push(line)
  });
  cleanups.push(() => running.stop());
  return running;
}

async function until(done: () => boolean, label: string, ms = 10_000): Promise<void> {
  const deadline = Date.now() + ms;
  while (!done()) {
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

const sha256 = (bytes: Uint8Array) => createHash("sha256").update(bytes).digest("hex");

describe("direct callback transport (injected fetch, not real HTTPS)", () => {
  it("acknowledges direct 200 headers even when the unused response body errors", async () => {
    const { store, noticeId } = await storeWithNotice(true);
    const transport = vi.fn(async () => new Response(new ReadableStream({
      start(controller) { controller.error(new Error("unused receiver body failed")); }
    }), { status: 200 }));
    vi.stubGlobal("fetch", transport);
    cleanups.push(() => vi.unstubAllGlobals());
    const running = new ServeRunEventsSender({ notices: store.notices, credential: {
      url: "", keyId: "", secret: randomBytes(32).toString("hex"), directOrigins: [new URL(WEBHOOK).origin]
    }, pollMs: 5, log: () => {} });
    cleanups.push(() => running.stop());
    expect(await running.flush(100)).toBe(0);
    expect(store.notices.get(noticeId)).toMatchObject({ state: "sent", tries: 1, lastStatus: 200 });
    expect(transport).toHaveBeenCalledTimes(1);
  });

  it("signs the exact destination bytes and retries them unchanged across a durable restart, acknowledging 204", async () => {
    const { store, noticeId, body } = await storeWithNotice(true);
    const secret = randomBytes(32).toString("hex");
    const credential = { url: "", keyId: "", secret, directOrigins: [new URL(WEBHOOK).origin] };
    const seen: Array<{ url: string; body: string; headers: Headers; redirect: RequestRedirect | undefined }> = [];
    vi.stubGlobal("fetch", async (url: string, init: RequestInit) => {
      seen.push({ url: String(url), body: String(init.body), headers: new Headers(init.headers), redirect: init.redirect });
      return new Response(null, { status: seen.length === 1 ? 503 : 204 });
    });
    cleanups.push(() => vi.unstubAllGlobals());
    const first = new ServeRunEventsSender({ notices: store.notices, credential, pollMs: 5, log: () => {} });
    expect(await first.flush(40)).toBe(1);
    await first.stop();
    expect(seen).toHaveLength(1);
    expect(seen[0]!.url).toBe(WEBHOOK);
    store.close();
    const reopened = await StudioDevStore.open({ location: store.location, runEvents: { environment: "production", revision: 9, ...{ directOrigins: credential.directOrigins } } });
    cleanups.push(() => reopened.close());
    const second = new ServeRunEventsSender({ notices: reopened.notices, credential, pollMs: 5, log: () => {} });
    cleanups.push(() => second.stop());
    expect(await second.flush(5_000)).toBe(0);
    expect(seen).toHaveLength(2);
    const key = await webcrypto.subtle.importKey("raw", new TextEncoder().encode(secret), { name: "HMAC", hash: "SHA-256" }, false, ["verify"]);
    for (const sent of seen) {
      expect(sent.url).toBe(WEBHOOK);
      expect(sent.body).toBe(body);
      expect(sent.redirect).toBe("error");
      expect(sent.headers.has("x-api-key") || sent.headers.has("x-secret-key")).toBe(false);
      expect(sent.headers.get("idempotency-key")).toBe(noticeId);
      const signature = sent.headers.get("x-omega-signature") ?? "";
      expect(signature).toMatch(/^sha256=[0-9a-f]{64}$/);
      expect(await webcrypto.subtle.verify("HMAC", key, Buffer.from(signature.slice(7), "hex"), new TextEncoder().encode(sent.body))).toBe(true);
      expect(await webcrypto.subtle.verify("HMAC", key, Buffer.from(signature.slice(7), "hex"), new TextEncoder().encode(sent.body + " "))).toBe(false);
      expect(sent.body.includes(secret)).toBe(false);
    }
    expect(reopened.notices.get(noticeId)).toMatchObject({ body, state: "sent", tries: 2, lastStatus: 204 });
  });

  it("does not reinterpret central outbox bytes as direct callbacks or direct bytes as central notices", async () => {
    const transport = vi.fn(async () => new Response(null, { status: 202 }));
    vi.stubGlobal("fetch", transport);
    cleanups.push(() => vi.unstubAllGlobals());
    for (const direct of [false, true]) {
      const { store, noticeId } = await storeWithNotice(direct);
      const credential = { url: "https://relay.example.com/events", keyId: "", secret: randomBytes(32).toString("hex"), ...(!direct ? { directOrigins: [new URL(WEBHOOK).origin] } : {}) };
      const running = new ServeRunEventsSender({ notices: store.notices, credential, log: () => {} });
      await running.flush(30);
      await running.stop();
      expect(transport).not.toHaveBeenCalled();
      expect(store.notices.get(noticeId)).toMatchObject({ state: "pending", lastCode: "delivery_mode_mismatch" });
    }
  });

  it("denies an unapproved direct destination before transport even for a persisted notice", async () => {
    const { store, noticeId } = await storeWithNotice(true);
    const transport = vi.fn(async () => new Response(null, { status: 204 }));
    vi.stubGlobal("fetch", transport);
    cleanups.push(() => vi.unstubAllGlobals());
    const running = new ServeRunEventsSender({ notices: store.notices, credential: {
      url: "", keyId: "", secret: randomBytes(32).toString("hex"), ...{ directOrigins: ["https://other.example.com"] }
    }, log: () => {} });
    await running.flush(40);
    await running.stop();
    expect(transport).not.toHaveBeenCalled();
    expect(store.notices.get(noticeId)).toMatchObject({ state: "rejected", lastCode: "callback_destination_refused" });
  });
});

describe("the run events sender", () => {
  it("retries a 503 with the same notice id and the same bytes, then marks the notice sent on 202 with what the answer says", async () => {
    const { store, noticeId, body } = await storeWithNotice();
    const route = await stub([{ status: 503, body: JSON.stringify({ error: { code: "relay_unavailable", message: "later", reason: "not_linked" } }) }, accepted("unmatched")]);
    cleanups.push(() => route.close());
    const lines: string[] = [];
    sender(store, route.url, lines).start();
    await until(() => store.notices.get(noticeId)?.state === "sent", "sent");
    expect(route.seen).toHaveLength(2);
    for (const request of route.seen) {
      expect(request.headers["x-api-key"]).toBe("test-key-id");
      expect(request.headers["x-secret-key"]).toBe("test-secret");
      expect(request.headers["idempotency-key"]).toBe(noticeId);
      expect(request.headers["content-type"]).toBe("application/json");
      expect(request.headers["user-agent"]).toMatch(/^omega-server\/\S+ run-events\/1$/);
      expect(request.body.toString("utf8")).toBe(body);
      expect(checkNoticeBytes(request.body)).toEqual({ status: 202, step: "accepted" });
      expect((JSON.parse(request.body.toString("utf8")) as { notice_id: string }).notice_id).toBe(noticeId);
    }
    expect(sha256(route.seen[0]!.body)).toBe(sha256(route.seen[1]!.body));
    expect(store.notices.get(noticeId)).toMatchObject({ state: "sent", tries: 2, lastStatus: 202, eventId: "evt_01M5HJ03YMFHNNMJ9R4WB0BX73", webhookStatus: "unmatched" });
    for (const line of lines) {
      expect(line).not.toContain(WEBHOOK);
      expect(line).not.toContain(CONTEXT_VALUE);
      expect(line).not.toContain("test-secret");
    }
  });

  for (const [status, code] of [[400, "invalid_field"], [409, "notice_conflict"], [413, "payload_too_large"]] as const) {
    it(`stops for good on ${status} ${code}: the notice is rejected with that code and never sent again`, async () => {
      const { store, noticeId } = await storeWithNotice();
      const route = await stub([refusedWith(status, code)]);
      cleanups.push(() => route.close());
      const lines: string[] = [];
      sender(store, route.url, lines).start();
      await until(() => store.notices.get(noticeId)?.state === "rejected", "rejected");
      await new Promise((resolve) => setTimeout(resolve, 300));
      expect(route.seen).toHaveLength(1);
      expect(store.notices.get(noticeId)).toMatchObject({ state: "rejected", lastStatus: status, lastCode: code, tries: 1 });
      expect(lines.some((line) => line.includes(noticeId) && line.includes(code))).toBe(true);
      expect(lines.join("\n")).not.toContain(WEBHOOK);
      expect(lines.join("\n")).not.toContain(CONTEXT_VALUE);
    });
  }

  it("waits for Retry-After on 429 before trying again", async () => {
    const { store, noticeId } = await storeWithNotice();
    const route = await stub([{ status: 429, headers: { "retry-after": "1" }, body: JSON.stringify({ error: { code: "rate_limited", message: "slow down" } }) }, accepted()]);
    cleanups.push(() => route.close());
    sender(store, route.url, []).start();
    await until(() => store.notices.get(noticeId)?.state === "sent", "sent");
    expect(route.seen[1]!.at - route.seen[0]!.at).toBeGreaterThanOrEqual(900);
  });

  it("does not take another 2xx, a hang-up or a refused connection for an answer: it tries again", async () => {
    const { store, noticeId } = await storeWithNotice();
    const route = await stub([{ status: 200, body: "{}" }, "hang-up", accepted()]);
    cleanups.push(() => route.close());
    sender(store, route.url, []).start();
    await until(() => store.notices.get(noticeId)?.state === "sent", "sent");
    expect(route.seen).toHaveLength(3);
    expect(new Set(route.seen.map((request) => request.headers["idempotency-key"]))).toEqual(new Set([noticeId]));

    const second = await storeWithNotice();
    const closed = await stub([accepted()]);
    const url = closed.url;
    await closed.close();
    const offline = sender(second.store, url, []);
    offline.start();
    await until(() => (second.store.notices.get(second.noticeId)?.tries ?? 0) >= 2, "two failed tries");
    expect(second.store.notices.get(second.noticeId)).toMatchObject({ state: "pending", lastStatus: null });
  });

  it("flush sends what is due and reports how many notices are still pending", async () => {
    const { store, noticeId } = await storeWithNotice();
    const route = await stub([accepted()]);
    cleanups.push(() => route.close());
    const running = sender(store, route.url, []);
    expect(await running.flush(5_000)).toBe(0);
    expect(store.notices.get(noticeId)?.state).toBe("sent");

    const other = await storeWithNotice();
    const down = await stub([{ status: 503, body: "{}" }]);
    cleanups.push(() => down.close());
    expect(await sender(other.store, down.url, []).flush(300)).toBe(1);
    expect(other.store.notices.get(other.noticeId)?.state).toBe("pending");
  });
});

describe("the delivery window of a recovered outcome", () => {
  it("starts when the notice is recorded (created_at), not when the runner ended (run.ended_at)", async () => {
    const dir = await mkdtemp(path.join(tmpdir(), "omega-run-events-window-"));
    const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite"), runEvents: { environment: "production", revision: 2 } });
    cleanups.push(async () => { store.close(); await rm(dir, { recursive: true, force: true }); });
    const HOUR = 60 * 60_000;
    const now = Date.now();
    const iso = (ms: number) => new Date(ms).toISOString();
    const trace = "4bf92f3577b34da6a3ce929d0e0e4736";
    const workflow: AgentWorkflow = { id: "flow", name: "Flow", nodes: [{ id: "input", kind: "input" }], edges: [] };
    // Core saved each run's result 80 hours ago, and the process died before Studio's index said so.
    const created = iso(now - 81 * HOUR);
    const started = iso(now - 81 * HOUR + 100);
    const coreEnded = iso(now - 80 * HOUR);
    const recordedAt: Record<string, string> = { recorded_now: iso(now), recorded_73_hours_ago: iso(now - 73 * HOUR) };
    for (const [id, at] of Object.entries(recordedAt)) {
      store.index.start({
        id, workflowId: "flow", traceId: trace, executionId: id, createdAt: created, startedAt: started, workflow, input: { input: "hi" }, steps: [], checkpoints: []
      }, { pid: process.pid, server: "server-that-stopped", attempt: `${id}-1` });
      await store.runs.save({
        workflow, input: { input: "hi" }, createdAt: created,
        run: { id, workflowId: "flow", traceId: trace, status: "succeeded", startedAt: started, endedAt: coreEnded, supersteps: 0, output: null, steps: [], checkpoints: [] }
      });
      // The recovery write: it settles the run as core saved it and records the notice, at `at`.
      expect(store.index.endGone(id, `${id}-1`, at)).toBe("succeeded");
    }
    const rows = Object.fromEntries(Object.keys(recordedAt).map((id) => [id, store.notices.forRun(id)[0]!]));
    for (const [id, row] of Object.entries(rows)) {
      const run = (JSON.parse(row.body) as { run: { ended_at: string; status: string } }).run;
      expect(run.ended_at, id).toBe(coreEnded);
      expect(row.createdAt, id).toBe(recordedAt[id]);
      expect(Date.parse(run.ended_at), id).toBeLessThan(Date.parse(row.createdAt));
      expect(run.status, id).toBe("succeeded");
      expect(checkNoticeBytes(Buffer.from(row.body, "utf8")), id).toEqual({ status: 202, step: "accepted" });
    }
    // Both runs ended more than 72 hours ago. The notice recorded now is sent; the one recorded 73 hours ago expires.
    const route = await stub([accepted()]);
    cleanups.push(() => route.close());
    expect(await sender(store, route.url, []).flush(5_000)).toBe(0);
    expect(store.notices.get(rows.recorded_now!.noticeId)?.state).toBe("sent");
    expect(store.notices.get(rows.recorded_73_hours_ago!.noticeId)).toMatchObject({ state: "expired", lastCode: "expired", tries: 0 });
    expect(route.seen.map((request) => request.headers["idempotency-key"])).toEqual([rows.recorded_now!.noticeId]);
  }, 30_000);
});
