import { spawn } from "node:child_process";
import { request } from "node:http";
import type { connect } from "node:net";
import { afterEach, describe, expect, it } from "vitest";

import { openBrowserViewer, type BrowserViewer } from "./viewer-bridge.js";
import { delay, get, readPage, webSocket, type Reply } from "./viewer.test-support.js";

/** Who holds the desktop, as the bridge reports it to its host. */
type Who = "you" | "agent";

/** The control report: the page tells the bridge who holds the desktop, and the bridge tells its host only when that changes. */
const viewers: BrowserViewer[] = [];
const sockets: Array<ReturnType<typeof connect>> = [];

afterEach(async () => {
  for (const socket of sockets.splice(0)) socket.destroy();
  for (const viewer of viewers.splice(0)) await viewer.close();
});

const open = async (onControl?: (who: Who) => void): Promise<BrowserViewer> => {
  const viewer = await openBrowserViewer({
    password: "Abcd2345",
    spawnTunnel: () => spawn("cat", [], { stdio: ["pipe", "pipe", "ignore"] }),
    ...(onControl === undefined ? {} : { onControl })
  } as Parameters<typeof openBrowserViewer>[0]);
  viewers.push(viewer);
  return viewer;
};

/** The control secret the page holds; `readPage` returns only the password and the session. */
function readControl(body: string): string {
  const secret = /<meta name="omega-control" content="([^"]+)">/u.exec(body)?.[1];
  if (secret === undefined) throw new Error("the page holds no control secret");
  return secret;
}

interface Send {
  readonly method?: string;
  readonly path?: string;
  readonly body?: string | Buffer;
  /** Headers to send; a header set to `undefined` is left out. */
  readonly headers?: Record<string, string | undefined>;
}

/** One request on its own connection, with exactly the given Host, Origin and secret headers. */
function send(port: number, options: Send): Promise<Reply> {
  const body = typeof options.body === "string" ? Buffer.from(options.body) : options.body ?? Buffer.alloc(0);
  const headers: Record<string, string> = { "content-length": String(body.length) };
  for (const [name, value] of Object.entries(options.headers ?? {})) if (value !== undefined) headers[name] = value;
  return new Promise((resolve, reject) => {
    const outgoing = request({ host: "127.0.0.1", port, method: options.method ?? "POST", path: options.path ?? "/control", headers, agent: false, setHost: false }, (incoming) => {
      const chunks: Buffer[] = [];
      incoming.on("data", (chunk: Buffer) => chunks.push(chunk));
      incoming.on("end", () => resolve({ status: incoming.statusCode ?? 0, headers: incoming.headers, body: Buffer.concat(chunks).toString("utf8") }));
    });
    outgoing.on("error", reject);
    outgoing.end(body);
  });
}

/** The headers a page's own report carries. */
const own = (port: number, secret: string): Record<string, string> => ({
  host: `127.0.0.1:${port}`,
  origin: `http://127.0.0.1:${port}`,
  "x-omega-control": secret
});

/** A page as a browser runs it: the first answer, its control secret, and its WebSocket opened with its session. */
async function livePage(viewer: BrowserViewer): Promise<{ secret: string; socket: ReturnType<typeof connect> }> {
  const body = (await get(viewer.url)).body;
  const { session } = readPage(body);
  const secret = readControl(body);
  const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${session}` });
  sockets.push(socket);
  socket.on("error", () => undefined);
  expect(status).toBe(101);
  return { secret, socket };
}

/** What makes two plain 404 answers the same: status, type, body and every security header. */
const plain = (reply: Reply) => ({
  status: reply.status,
  body: reply.body,
  "content-type": reply.headers["content-type"],
  "cache-control": reply.headers["cache-control"],
  "referrer-policy": reply.headers["referrer-policy"],
  "content-security-policy": reply.headers["content-security-policy"],
  "x-content-type-options": reply.headers["x-content-type-options"],
  "cross-origin-resource-policy": reply.headers["cross-origin-resource-policy"],
  "x-frame-options": reply.headers["x-frame-options"]
});

async function until(check: () => boolean, ms = 3000): Promise<void> {
  for (let waited = 0; waited < ms && !check(); waited += 20) await delay(20);
}

describe("a control report from the viewer page", () => {
  it("answers 204 with no body and tells the host once for each change, in order", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    const { secret } = await livePage(viewer);
    const you = await send(viewer.port, { body: "you", headers: own(viewer.port, secret) });
    expect(you.status).toBe(204);
    expect(you.body).toBe("");
    expect(calls).toEqual(["you"]);
    const agent = await send(viewer.port, { body: "agent", headers: own(viewer.port, secret) });
    expect(agent.status).toBe(204);
    expect(agent.body).toBe("");
    expect(calls).toEqual(["you", "agent"]);
    const again = await send(viewer.port, { body: "agent", headers: own(viewer.port, secret) });
    expect(again.status).toBe(204);
    expect(again.body).toBe("");
    expect(calls).toEqual(["you", "agent"]);
  });

  it("gets the plain not-found answer for every wrong request and tells the host nothing", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    const { secret } = await livePage(viewer);
    const port = viewer.port;
    const reference = plain(await get(`http://127.0.0.1:${port}/nope`));
    expect(reference.status).toBe(404);
    expect(reference["content-type"]).toBe("text/plain; charset=utf-8");
    expect(reference.body).toBe("not found\n");
    const right = own(port, secret);
    const wrong: Record<string, Send> = {
      "a wrong secret": { body: "you", headers: { ...right, "x-omega-control": `${secret.slice(0, -1)}${secret.endsWith("A") ? "B" : "A"}` } },
      "no secret header": { body: "you", headers: { ...right, "x-omega-control": undefined } },
      "no Origin": { body: "you", headers: { ...right, origin: undefined } },
      "a wrong Origin": { body: "you", headers: { ...right, origin: "http://evil.example" } },
      "a wrong Host": { body: "you", headers: { ...right, host: `localhost:${port}` } },
      "GET": { method: "GET", headers: right },
      "PUT": { method: "PUT", body: "you", headers: right },
      "the body YOU": { body: "YOU", headers: right },
      "the body you with a newline": { body: "you\n", headers: right },
      "the body other": { body: "other", headers: right },
      "an empty body": { body: "", headers: right },
      "a body over 16 bytes": { body: `you${" ".repeat(14)}`, headers: right },
      "a long body that starts with agent": { body: `agent${"x".repeat(59)}`, headers: right },
      "the path /control/": { path: "/control/", body: "you", headers: right },
      "another path": { path: "/nope", body: "you", headers: right }
    };
    for (const [name, options] of Object.entries(wrong)) {
      expect({ name, answer: plain(await send(port, options)) }).toEqual({ name, answer: reference });
    }
    expect(calls).toEqual([]);
    // The secret was live the whole time: the page's own report still works.
    expect((await send(port, { body: "you", headers: right })).status).toBe(204);
    expect(calls).toEqual(["you"]);
  });

  it("is refused with the plain not-found answer before the page's WebSocket is open", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    const body = (await get(viewer.url)).body;
    const secret = readControl(body);
    const reference = plain(await get(`http://127.0.0.1:${viewer.port}/nope`));
    expect(plain(await send(viewer.port, { body: "you", headers: own(viewer.port, secret) }))).toEqual(reference);
    expect(calls).toEqual([]);
    const { status, socket } = await webSocket(viewer.port, { origin: `http://127.0.0.1:${viewer.port}`, protocol: `omega.${readPage(body).session}` });
    sockets.push(socket);
    socket.on("error", () => undefined);
    expect(status).toBe(101);
    expect((await send(viewer.port, { body: "you", headers: own(viewer.port, secret) })).status).toBe(204);
    expect(calls).toEqual(["you"]);
  });
});

describe("control going back to the agent", () => {
  it("is reported when the page's WebSocket drops while the person holds the desktop, and the old secret opens nothing after", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    const { secret, socket } = await livePage(viewer);
    expect((await send(viewer.port, { body: "you", headers: own(viewer.port, secret) })).status).toBe(204);
    expect(calls).toEqual(["you"]);
    socket.destroy();
    await until(() => calls.length >= 2);
    expect(calls).toEqual(["you", "agent"]);
    const reference = plain(await get(`http://127.0.0.1:${viewer.port}/nope`));
    expect(plain(await send(viewer.port, { body: "you", headers: own(viewer.port, secret) }))).toEqual(reference);
    expect(calls).toEqual(["you", "agent"]);
  });

  it("is reported before close() resolves when the person holds the desktop", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    const { secret } = await livePage(viewer);
    expect((await send(viewer.port, { body: "you", headers: own(viewer.port, secret) })).status).toBe(204);
    await viewer.close();
    expect(calls).toEqual(["you", "agent"]);
  });

  it("is not reported by close() when the agent already holds the desktop", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    const { secret } = await livePage(viewer);
    expect((await send(viewer.port, { body: "you", headers: own(viewer.port, secret) })).status).toBe(204);
    expect((await send(viewer.port, { body: "agent", headers: own(viewer.port, secret) })).status).toBe(204);
    await viewer.close();
    expect(calls).toEqual(["you", "agent"]);
  });

  it("is not reported by close() when no one took over", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => calls.push(who));
    await livePage(viewer);
    await viewer.close();
    expect(calls).toEqual([]);
  });
});

describe("a host whose control callback throws", () => {
  it("still gets 204 for the report and the bridge keeps serving", async () => {
    const calls: Who[] = [];
    const viewer = await open((who) => { calls.push(who); throw new Error("the host failed"); });
    const { secret } = await livePage(viewer);
    const you = await send(viewer.port, { body: "you", headers: own(viewer.port, secret) });
    expect(you.status).toBe(204);
    expect(you.body).toBe("");
    expect((await get(`http://127.0.0.1:${viewer.port}/app.js`)).status).toBe(200);
    const agent = await send(viewer.port, { body: "agent", headers: own(viewer.port, secret) });
    expect(agent.status).toBe(204);
    expect(calls).toEqual(["you", "agent"]);
  });
});

describe("the viewer's content security policy", () => {
  it("lets the page connect to its WebSocket and to the control address on its own origin, and to nothing else", async () => {
    const viewer = await open();
    const host = `127.0.0.1:${viewer.port}`;
    const expected = `default-src 'self'; script-src 'self'; style-src 'self'; img-src 'self' data: blob:; connect-src ws://${host} ${host}/control; frame-ancestors 'none'; base-uri 'none'; form-action 'none'`;
    expect((await get(viewer.url)).headers["content-security-policy"]).toBe(expected);
    expect((await get(`http://${host}/app.js`)).headers["content-security-policy"]).toBe(expected);
    expect((await get(`http://${host}/nope`)).headers["content-security-policy"]).toBe(expected);
  });
});

describe("the control secret on the viewer page", () => {
  it("is one 32-character base64url meta tag that never appears in the viewer address", async () => {
    const viewer = await open();
    const body = (await get(viewer.url)).body;
    const tags = [...body.matchAll(/<meta name="omega-control" content="([^"]*)">/gu)];
    expect(tags).toHaveLength(1);
    expect(body.split('name="omega-control"')).toHaveLength(2);
    const secret = tags[0]![1]!;
    expect(secret).toMatch(/^[A-Za-z0-9_-]{32}$/u);
    expect(viewer.url).not.toContain(secret);
    const { password, session } = readPage(body);
    expect(secret).not.toBe(password);
    expect(secret).not.toBe(session);
  });

  it("is sent by the page script with each report, and a failed Take over tells the person to try again", async () => {
    const viewer = await open();
    const script = (await get(`http://127.0.0.1:${viewer.port}/app.js`)).body;
    expect(script).toMatch(/fetch\(\s*["']\/control["']/u);
    expect(script).toMatch(/method:\s*["']POST["']/u);
    expect(script).toContain('"x-omega-control"');
    expect(script).toContain("Take over did not reach the desktop. Select Take over to try again.");
  });
});
