import { spawn } from "node:child_process";
import { request } from "node:http";
import type { Socket } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer, type ViewerControl } from "./viewer-bridge.js";
import { delay, get, readPage, webSocket, type Reply } from "./viewer.test-support.js";

/**
 * A Take over the host could not complete: when the promise `onControl("you")` returned rejects (a release that failed), or has not settled
 * after 3 seconds, the page's `you` report gets a non-2xx answer with no detail, the bridge goes back to the agent and tells the host `agent`,
 * so the page keeps the agent in control and shows its failed-Take-over hint. A plain or resolved `onControl` keeps the 204.
 */
const viewers: BrowserViewer[] = [];
const sockets: Socket[] = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

/** The longest the bridge waits for the host's Take over. */
const SETTLE_MS = 3_000;

async function open(onControl: (who: ViewerControl) => void | PromiseLike<void>): Promise<BrowserViewer> {
  const viewer = await openBrowserViewer({ password: "Abcd2345", spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }), onControl });
  viewers.push(viewer);
  return viewer;
}

async function livePage(viewer: BrowserViewer): Promise<{ secret: string; socket: Socket }> {
  const body = (await get(viewer.url)).body;
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  if (secret === undefined) throw new Error("the page holds no control secret");
  const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
  sockets.push(socket);
  socket.on("error", () => undefined);
  expect(status).toBe(101);
  return { secret, socket };
}

/** The page's own report, and how long its answer took. */
function report(port: number, secret: string, who: ViewerControl): Promise<Reply & { ms: number }> {
  const started = Date.now();
  return new Promise((resolve, reject) => {
    const outgoing = request({
      host: "127.0.0.1", port, method: "POST", path: "/control", agent: false,
      headers: { host: `127.0.0.1:${port}`, origin: `http://127.0.0.1:${port}`, "x-omega-control": secret, "content-length": String(who.length) }
    }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8"), ms: Date.now() - started }));
    });
    outgoing.on("error", reject);
    outgoing.end(who);
  });
}

const ok = (status: number) => status >= 200 && status < 300;

describe("a Take over whose release the host could not confirm", () => {
  it("gets a non-2xx answer after 3 s when the host's promise has not settled, and the bridge goes back to the agent", async () => {
    const calls: ViewerControl[] = [];
    let hang = true;
    const viewer = await open((who) => { calls.push(who); return who === "you" && hang ? new Promise<void>(() => undefined) : undefined; });
    const { secret } = await livePage(viewer);
    const answer = await report(viewer.port, secret, "you");
    expect(ok(answer.status)).toBe(false);
    expect(answer.ms).toBeGreaterThanOrEqual(SETTLE_MS - 100);
    expect(answer.ms).toBeLessThan(SETTLE_MS + 1_500);
    expect(calls).toEqual(["you", "agent"]);
    // The bridge holds the agent state: a later Take over is a change again, and one the host completes gets the 204.
    hang = false;
    const again = await report(viewer.port, secret, "you");
    expect(again.status).toBe(204);
    expect(calls).toEqual(["you", "agent", "you"]);
  }, 15_000);

  it("gets a non-2xx answer at once, with no detail, when the host's promise rejects, and the host is told agent", async () => {
    const calls: ViewerControl[] = [];
    const viewer = await open((who) => { calls.push(who); return who === "you" ? Promise.reject(new Error("the release of Shift_L failed twice")) : undefined; });
    const { secret } = await livePage(viewer);
    const answer = await report(viewer.port, secret, "you");
    expect(ok(answer.status)).toBe(false);
    expect(answer.ms).toBeLessThan(1_000);
    expect(answer.body).not.toContain("Shift_L");
    expect(answer.body).not.toContain("release");
    expect(calls).toEqual(["you", "agent"]);
    // A Hand back now is no change: the host is not told again.
    expect((await report(viewer.port, secret, "agent")).status).toBe(204);
    expect(calls).toEqual(["you", "agent"]);
  });

  it("tells the host agent once when the page's WebSocket closes while the host's promise is pending", async () => {
    const calls: ViewerControl[] = [];
    const viewer = await open((who) => { calls.push(who); return who === "you" ? new Promise<void>(() => undefined) : undefined; });
    const { secret, socket } = await livePage(viewer);
    const answer = report(viewer.port, secret, "you");
    await delay(200);
    socket.destroy();
    for (let waited = 0; waited < 2_000 && calls.length < 2; waited += 20) await delay(20);
    expect(calls).toEqual(["you", "agent"]);
    expect(ok((await answer).status)).toBe(false);
    await delay(100);
    expect(calls).toEqual(["you", "agent"]);
  }, 15_000);
});

describe("a Take over the host completes", () => {
  it("gets the 204 for a resolved promise, a plain return and a throw alike, and a Hand back whose promise rejects keeps its 204", async () => {
    for (const host of [
      (who: ViewerControl) => (who === "you" ? Promise.resolve() : undefined),
      () => undefined,
      () => { throw new Error("the host failed"); },
      (who: ViewerControl) => (who === "agent" ? Promise.reject(new Error("a release on hand-back failed")) : undefined)
    ]) {
      const calls: ViewerControl[] = [];
      const viewer = await open((who) => { calls.push(who); return host(who); });
      const { secret } = await livePage(viewer);
      expect((await report(viewer.port, secret, "you")).status).toBe(204);
      expect((await report(viewer.port, secret, "agent")).status).toBe(204);
      expect(calls).toEqual(["you", "agent"]);
    }
  });
});
