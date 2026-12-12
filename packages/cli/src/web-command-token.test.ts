// `omega web` authenticates its callers with a per-start token (known issue: it relied on loopback plus Origin and Host
// checks, so any local process, or another user on the host, could drive it). The address printed at start carries a
// one-time launch token; the page exchanges it for an HttpOnly, SameSite=Strict session cookie and drops it from the URL.
// Every /api/ request needs that session; the Origin and Host checks still apply on top.
import { afterEach, describe, expect, it, vi } from "vitest";
import { request as httpRequest } from "node:http";
import { createWebChatServer, webCommand, type WebChatServerHandle } from "./web-command.js";

interface Answer { readonly status: number; readonly body: string; readonly headers: Record<string, string | string[] | undefined> }

function raw(port: number, options: { readonly method: string; readonly path: string; readonly headers?: Record<string, string>; readonly body?: string }): Promise<Answer> {
  return new Promise((resolve, reject) => {
    const req = httpRequest({ host: "127.0.0.1", port, method: options.method, path: options.path, headers: options.headers }, (res) => {
      let data = "";
      res.setEncoding("utf8");
      res.on("data", (chunk: string) => { data += chunk; });
      res.on("end", () => resolve({ status: res.statusCode ?? 0, body: data, headers: res.headers }));
    });
    req.on("error", reject);
    if (options.body !== undefined) req.write(options.body);
    req.end();
  });
}

const LOCAL = { host: "127.0.0.1" };
const chat = (message: string) => JSON.stringify({ message, sessionId: "token-test" });

/** The launch token of a handle's printed address. */
function launchToken(handle: WebChatServerHandle): string {
  const token = new URL(handle.launchUrl).searchParams.get("token");
  expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
  return token!;
}

/** Exchanges the launch token as a browser would: the session cookie it sets. */
async function exchange(handle: WebChatServerHandle, token = launchToken(handle)): Promise<Answer> {
  return raw(handle.port, { method: "GET", path: `/?token=${encodeURIComponent(token)}`, headers: LOCAL });
}

describe("omega web — per-start token", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    await handle?.close();
    handle = undefined;
  });

  it("omega web refuses an API request without the session token (401) even from loopback", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    for (const [method, path] of [["GET", "/api/traces"], ["GET", "/api/tools"], ["GET", "/api/memory"], ["POST", "/api/chat"], ["POST", "/api/chat/stream"]] as const) {
      const answer = await raw(handle.port, { method, path, headers: LOCAL, ...(method === "POST" ? { body: chat("hello") } : {}) });
      expect(answer.status, `${method} ${path}`).toBe(401);
      expect(JSON.parse(answer.body)).toMatchObject({ error: "unauthorized" });
    }
    // A session cookie that is not this server's, and a bearer header that is not, are refused too.
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, cookie: `omega_web_session_${String(handle.port)}=forged` } })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, authorization: "Bearer forged" } })).status).toBe(401);
  });

  it("the browser URL printed at start carries a one-time token that is exchanged for an HttpOnly, SameSite=Strict cookie and removed from the URL", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    expect(handle.launchUrl.startsWith(`${handle.url}/?token=`)).toBe(true);
    const exchanged = await exchange(handle);
    expect(exchanged.status).toBe(303);
    expect(exchanged.headers.location).toBe("/"); // The token leaves the address bar and the history.
    const cookie = [exchanged.headers["set-cookie"] ?? []].flat().find((value) => value.startsWith(`omega_web_session_${String(handle!.port)}=`));
    expect(cookie).toBeDefined();
    expect(cookie).toMatch(/;\s*HttpOnly/i);
    expect(cookie).toMatch(/;\s*SameSite=Strict/i);
    const pathMatch = /;\s*Path=(\/api\/s\/[A-Za-z0-9_-]+\/)/i.exec(cookie!);
    expect(pathMatch).not.toBeNull();
    expect(cookie).toMatch(/;\s*Max-Age=\d+/i);
    const cookiePath = pathMatch![1]!;
    const session = cookie!.split(";")[0]!;
    const sessionValue = session.split("=")[1]!;
    expect(session).not.toContain(launchToken(handle)); // The session is not the printed token.
    // OME-1960: the browser session cookie works ONLY on its per-start unguessable path, never on plain `/api/*` and never as Authorization: Bearer.
    expect((await raw(handle.port, { method: "POST", path: "/api/chat", headers: { ...LOCAL, cookie: session, "content-type": "application/json" }, body: chat("hello") })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, authorization: `Bearer ${sessionValue}` } })).status).toBe(401);
    expect((await raw(handle.port, { method: "GET", path: `${cookiePath}traces`, headers: { ...LOCAL, authorization: `Bearer ${sessionValue}` } })).status).toBe(401);
    const answer = await raw(handle.port, { method: "POST", path: `${cookiePath}chat`, headers: { ...LOCAL, cookie: session, "content-type": "application/json" }, body: chat("hello") });
    expect(answer.status).toBe(200);
    expect((JSON.parse(answer.body) as { reply: string }).reply).toContain("Echo: hello");
    // Cross-port / cross-site Sec-Fetch-Site is refused on API calls (OME-1960).
    expect((await raw(handle.port, { method: "GET", path: `${cookiePath}traces`, headers: { ...LOCAL, cookie: session, "sec-fetch-site": "same-site" } })).status).toBe(403);
    // The handle's own session works the same way (what the CLI's own callers and these tests use).
    expect((await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...LOCAL, cookie: handle.cookie } })).status).toBe(200);
  });

  it("a wrong or reused one-time token is refused", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    // Under a foreign Host the exchange is refused by the Host check and does not spend the token.
    expect((await raw(handle.port, { method: "GET", path: `/?token=${launchToken(handle)}`, headers: { host: "evil.example" } })).status).toBe(403);
    const wrong = await exchange(handle, "x".repeat(43));
    expect(wrong.status).toBe(401);
    expect(wrong.headers["set-cookie"]).toBeUndefined();
    expect((await exchange(handle)).status).toBe(303);
    const reused = await exchange(handle);
    expect(reused.status).toBe(403);
    expect(JSON.parse(reused.body)).toEqual({ error: "forbidden", reason: "this address was already used or has expired; restart omega web for a new one" });
    expect(reused.headers["set-cookie"]).toBeUndefined();
  });

  it("the Origin and Host checks still apply", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const headers: Record<string, string> = { "content-type": "text/plain", ...(typeof handle.cookie === "string" ? { cookie: handle.cookie } : {}) };
    const crossSite = await raw(handle.port, { method: "POST", path: "/api/chat", headers: { ...headers, ...LOCAL, origin: "https://evil.example" }, body: chat("x") });
    expect(crossSite.status).toBe(403);
    const rebound = await raw(handle.port, { method: "GET", path: "/api/traces", headers: { ...headers, host: "evil.example" } });
    expect(rebound.status).toBe(403);
  });

  it("the token never appears in logs or error bodies", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const writeOut = process.stdout.write, writeErr = process.stderr.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let done: Promise<number> | undefined;
    const before = process.listeners("SIGINT");
    try {
      done = webCommand(["--backend", "echo", "--port", "0"]);
      for (let i = 0; i < 1000 && !out.join("").includes("running at"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.stdout.write = writeOut;
      process.stderr.write = writeErr;
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
    try {
      const printed = /running at (http:\/\/\S+)/.exec(out.join(""))?.[1];
      expect(printed).toMatch(/^http:\/\/127\.0\.0\.1:\d+\/\?token=[A-Za-z0-9_-]{32,}$/);
      const url = new URL(printed!);
      const token = url.searchParams.get("token")!;
      const port = Number(url.port);
      const bodies = [
        await raw(port, { method: "GET", path: "/api/traces", headers: LOCAL }),
        await raw(port, { method: "GET", path: `/?token=${token}x`, headers: LOCAL }),
        await raw(port, { method: "GET", path: `/api/traces?token=${token}`, headers: LOCAL })
      ];
      const exchanged = await raw(port, { method: "GET", path: `/?token=${token}`, headers: LOCAL });
      const session = [exchanged.headers["set-cookie"] ?? []].flat()[0]!.split(";")[0]!.split("=")[1]!;
      bodies.push(await raw(port, { method: "GET", path: `/?token=${token}`, headers: LOCAL }));
      bodies.push(await raw(port, { method: "POST", path: "/api/chat", headers: { ...LOCAL, cookie: `omega_web_session_${String(port)}=${session}`, origin: "https://evil.example" }, body: chat("x") }));
      for (const answer of bodies) {
        expect(answer.status).toBeGreaterThanOrEqual(400);
        expect(answer.body).not.toContain(token);
        expect(answer.body).not.toContain(session);
      }
      expect(err.join("")).not.toContain(token);
      expect(out.join("") + err.join("")).not.toContain(session);
    } finally {
      for (const listener of process.listeners("SIGINT").filter((one) => !before.includes(one))) (listener as (signal: string) => void)("SIGINT");
      await done;
    }
  });
});
describe("omega web --allow-remote: cookie flags, one-time address, boot warning (KI-101 ruling)", () => {
  let handle: WebChatServerHandle | undefined;
  afterEach(async () => {
    vi.useRealTimers();
    await handle?.close();
    handle = undefined;
  });
  const cookieOf = (answer: Answer): string => [answer.headers["set-cookie"] ?? []].flat()[0] ?? "";

  it("the session cookie is always HttpOnly, SameSite=Strict and Path=/, and is Secure only for https or X-Forwarded-Proto https", async () => {
    handle = await createWebChatServer({ backend: "echo" });
    const plain = cookieOf(await exchange(handle));
    expect(plain).toMatch(/;\s*HttpOnly/);
    expect(plain).toMatch(/;\s*SameSite=Strict/);
    expect(plain).toMatch(/;\s*Path=\//);
    expect(plain).not.toMatch(/;\s*Secure/i);
    await handle.close();
    handle = await createWebChatServer({ backend: "echo" });
    const proxied = cookieOf(await raw(handle.port, { method: "GET", path: `/?token=${launchToken(handle)}`, headers: { ...LOCAL, "x-forwarded-proto": "https" } }));
    expect(proxied).toMatch(/;\s*HttpOnly/);
    expect(proxied).toMatch(/;\s*SameSite=Strict/);
    expect(proxied).toMatch(/;\s*Path=\//);
    expect(proxied).toMatch(/;\s*Secure/);
    await handle.close();
    handle = await createWebChatServer({ backend: "echo" });
    const http = cookieOf(await raw(handle.port, { method: "GET", path: `/?token=${launchToken(handle)}`, headers: { ...LOCAL, "x-forwarded-proto": "http" } }));
    expect(http).not.toMatch(/;\s*Secure/i);
  });

  it("the one-time address expires after 10 minutes: a fixed 403, no cookie, and the token is not spent by a wrong one", async () => {
    vi.useFakeTimers({ toFake: ["Date"] });
    handle = await createWebChatServer({ backend: "echo" });
    vi.setSystemTime(Date.now() + 9 * 60_000);
    const stillGood = await exchange(handle);
    expect(stillGood.status).toBe(303);
    await handle.close();
    handle = await createWebChatServer({ backend: "echo" });
    vi.setSystemTime(Date.now() + 10 * 60_000 + 1_000);
    const late = await exchange(handle);
    expect(late.status).toBe(403);
    expect(JSON.parse(late.body)).toEqual({ error: "forbidden", reason: "this address was already used or has expired; restart omega web for a new one" });
    expect(late.headers["set-cookie"]).toBeUndefined();
    expect(late.body).not.toContain(launchToken(handle));
  });

  it("--allow-remote prints ONE value-free warning that there is no TLS here, and no address or token", async () => {
    const out: string[] = [];
    const err: string[] = [];
    const writeOut = process.stdout.write, writeErr = process.stderr.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: true, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    process.stderr.write = ((chunk: string | Uint8Array) => { err.push(String(chunk)); return true; }) as typeof process.stderr.write;
    let done: Promise<number> | undefined;
    const before = process.listeners("SIGINT");
    try {
      done = webCommand(["--backend", "echo", "--port", "0", "--host", "0.0.0.0", "--allow-remote"]);
      for (let i = 0; i < 1000 && !out.join("").includes("running at"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.stdout.write = writeOut;
      process.stderr.write = writeErr;
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
    try {
      const printed = /running at (http:\/\/\S+)/.exec(out.join(""))?.[1];
      const token = new URL(printed!).searchParams.get("token")!;
      const warnings = err.join("").split("\n").filter((line) => /^warning:/.test(line.trim()));
      expect(warnings).toHaveLength(1);
      expect(warnings[0]).toMatch(/no TLS/i);
      expect(warnings[0]).toMatch(/TLS-terminating proxy/);
      expect(warnings[0]).not.toContain(token);
      expect(warnings[0]).not.toContain("0.0.0.0");
      expect(err.join("")).not.toContain(token);
    } finally {
      for (const listener of process.listeners("SIGINT").filter((one) => !before.includes(one))) (listener as (signal: string) => void)("SIGINT");
      await done;
    }
  });

  it("DX-02: redacts ?token=... from non-TTY stdout and supports --token-file (mode 0600)", async () => {
    const { mkdtempSync, readFileSync, rmSync, statSync } = await import("node:fs");
    const { tmpdir } = await import("node:os");
    const path = await import("node:path");
    const dir = mkdtempSync(path.join(tmpdir(), "omega-web-tokfile-"));
    const tokenFile = path.join(dir, "launch.token");
    const out: string[] = [];
    const writeOut = process.stdout.write;
    const ttyDescriptor = Object.getOwnPropertyDescriptor(process.stdout, "isTTY");
    Object.defineProperty(process.stdout, "isTTY", { value: false, configurable: true });
    process.stdout.write = ((chunk: string | Uint8Array) => { out.push(String(chunk)); return true; }) as typeof process.stdout.write;
    let done: Promise<number> | undefined;
    const before = process.listeners("SIGINT");
    try {
      done = webCommand(["--backend", "echo", "--port", "0", "--token-file", tokenFile]);
      for (let i = 0; i < 1000 && !out.join("").includes("running at"); i += 1) await new Promise((resolve) => setTimeout(resolve, 20));
    } finally {
      process.stdout.write = writeOut;
      if (ttyDescriptor === undefined) Reflect.deleteProperty(process.stdout, "isTTY");
      else Object.defineProperty(process.stdout, "isTTY", ttyDescriptor);
    }
    try {
      const stdout = out.join("");
      expect(stdout).not.toContain("?token=");
      expect(stdout).toContain("not a terminal");
      const token = readFileSync(tokenFile, "utf8").trim();
      expect(token).toMatch(/^[A-Za-z0-9_-]{32,}$/);
      expect(stdout).not.toContain(token);
      expect(statSync(tokenFile).mode & 0o777).toBe(0o600);
      const printed = /running at (http:\/\/\S+)/.exec(stdout)?.[1];
      expect(printed).toMatch(/^http:\/\/127\.0\.0\.1:\d+$/);
      const port = Number(new URL(printed!).port);
      expect((await raw(port, { method: "GET", path: `/?token=${token}`, headers: LOCAL })).status).toBe(303);
    } finally {
      for (const listener of process.listeners("SIGINT").filter((one) => !before.includes(one))) (listener as (signal: string) => void)("SIGINT");
      await done;
      rmSync(dir, { recursive: true, force: true });
    }
  });
});
