// Cloud-only integration: real uvicorn through the authenticated public front, never a mocked bridge.
import { existsSync } from "node:fs";
import { copyFile, mkdir, mkdtemp, rm, symlink, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { importUserModule } from "@omega/studio";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "../agent-server.js";
import { startFrontServer } from "../front-server.js";
import { ServeOriginPolicy } from "../origin-policy.js";
import { mintServeToken, serveTokenDigest } from "../token.js";
import { createCustomMount } from "./custom.js";
import { SERVE_MOUNTS } from "./index.js";

const N = 1_048_576;
const FIRST = "data: first\n\n";
const upstreamToken = "PRIVATE_UPSTREAM_SENTINEL";
const operation = { method: "GET", path: "/studio/v1/info" };
const FIXTURE = fileURLToPath(new URL("../../../../studio-adapter-bridge/fixtures/asgi/app.py", import.meta.url));
const dirs: string[] = [];
const closers: (() => Promise<unknown>)[] = [];
type Get = (route: string, init?: RequestInit) => Promise<Response>;
type StreamState = {
  exists: boolean; pid: number; released: boolean; sent: number; generated: number;
  disconnected: boolean; closed: boolean; generator_closed: boolean; eof: boolean; failed: boolean;
};

async function deadline<T>(pending: Promise<T>, label: string, ms = 3_000): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    return await Promise.race([pending, new Promise<never>((_, reject) => {
      timer = setTimeout(() => reject(new Error(`Deadline: ${label}`)), ms);
    })]);
  } finally { clearTimeout(timer); }
}
afterEach(async () => {
  try { for (const close of closers.splice(0).reverse()) await deadline(close(), "fixture cleanup", 5_000); }
  finally { await Promise.all(dirs.splice(0).map(root => rm(root, { recursive: true, force: true }))); }
});
async function project(extra: Record<string, unknown> = { stream: true }, middleware = "around") {
  const venv = process.env.ASGI_TEST_VENV;
  expect(Boolean(venv), "NOT_RUN: ASGI_TEST_VENV must name the prepared cloud venv; missing is a failure, not a skip").toBe(true);
  if (!venv) throw new Error("NOT_RUN: missing ASGI_TEST_VENV");
  expect(existsSync(path.join(venv, "bin/python")), "prepared venv contains Python").toBe(true);
  const root = await mkdtemp(path.join(process.cwd(), "omega-custom-asgi-stream-"));
  dirs.push(root);
  await copyFile(FIXTURE, path.join(root, "app.py"));
  await symlink(venv, path.join(root, ".venv"), "dir");
  await mkdir(path.join(root, "state"));
  await writeFile(path.join(root, "omega.studio.json"), JSON.stringify({ entries: [], http: {
    mounts: [{ prefix: "/python/", asgi: "app:app", authorize: operation, ...extra }],
    middleware: [{ module: "./routes.mjs", export: middleware }]
  } }));
  await writeFile(path.join(root, "routes.mjs"), `export const calls = [];
export async function around(request, next) {
  calls.push('in'); const response = await next(); calls.push('out');
  response.headers.set('x-middleware', 'once'); return response;
}
export async function eager(request, next) {
  const response = await next();
  return new Response(await response.arrayBuffer(), { status: response.status, headers: response.headers });
}
`);
  return root;
}
async function serve(root: string, mode: "front" | "agent" = "front") {
  const token = mintServeToken();
  let url: string, admissions = 0;
  if (mode === "agent") {
    const server = await deadline(startAgentServer({ projectPath: root, token, port: 0,
      storePath: path.join(root, "state/runs.sqlite") }), "composed startup", 20_000);
    closers.push(() => server.close());
    url = server.url;
  } else {
    const mount = await deadline(createCustomMount(root, path.join(root, "state")), "ASGI startup", 15_000);
    closers.push(() => mount.close());
    const upstream = createServer((_req, res) => res.end("builtin"));
    await deadline(new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve)), "upstream listen");
    closers.push(() => new Promise<void>(resolve => { upstream.closeAllConnections(); upstream.close(() => resolve()); }));
    const front = await deadline(startFrontServer({ host: "127.0.0.1", port: 0, tokenDigest: serveTokenDigest(token),
      upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: upstreamToken },
      origins: new ServeOriginPolicy([]), studioPage: false,
      auth: { "server:read": () => { admissions++; return { allow: true }; } },
      health: () => ({ status: 200, body: { status: "ok", worker: "ready", deployment: null } }),
      draining: () => false, mounts: [mount, ...SERVE_MOUNTS] }), "front listen");
    closers.push(() => front.close(100));
    url = `http://127.0.0.1:${front.port}`;
  }
  const get: Get = (route, init = {}) => deadline(fetch(url + "/python" + route, {
    ...init, headers: { authorization: `Bearer ${token}`, ...init.headers }
  }), "public response headers");
  return { get, token, admissions: () => admissions };
}
async function state(get: Get, id: string, release = false): Promise<StreamState> {
  const response = await get(`/stream-state?id=${id}${release ? "&release=1" : ""}`);
  expect(response.status).toBe(200);
  return await deadline(response.json(), "stream state") as StreamState;
}
async function waitState(get: Get, id: string, predicate: (value: StreamState) => boolean, ms = 3_000) {
  const until = performance.now() + ms;
  return deadline((async () => {
    for (;;) {
      const value = await state(get, id);
      if (predicate(value)) return value;
      if (performance.now() >= until) throw new Error("Deadline: fixture state marker");
      await new Promise<void>(resolve => setTimeout(resolve, 10));
    }
  })(), "fixture state marker", ms);
}
async function healthy(get: Get, pid?: number) {
  const response = await get("/state");
  expect(response.status).toBe(200);
  expect(await deadline(response.json(), "healthy child")).toEqual({ started: true });
  const inspection = await deadline((await get("/inspect")).json(), "child PID") as { pid: number };
  if (pid !== undefined) expect(inspection.pid, "the same child, not a replacement, survives").toBe(pid);
  return inspection.pid;
}
async function prefix(reader: ReadableStreamDefaultReader<Uint8Array>, size: number) {
  return deadline((async () => {
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (total < size) {
      const next = await reader.read();
      expect(next.done, "first event must precede EOF").toBe(false);
      chunks.push(next.value!); total += next.value!.byteLength;
    }
    return Buffer.concat(chunks);
  })(), "first event while EOF is gated");
}
async function remainder(reader: ReadableStreamDefaultReader<Uint8Array>) {
  return deadline((async () => {
    const chunks: Uint8Array[] = [];
    for (;;) {
      const next = await reader.read();
      if (next.done) return Buffer.concat(chunks);
      chunks.push(next.value);
    }
  })(), "successful body EOF");
}
async function failedBody(reader: ReadableStreamDefaultReader<Uint8Array>) {
  // Only a rejection from the public body's read is success here. A deadline is outside the catch;
  // done:true (including a silently truncated body) is explicitly a failed assertion.
  return deadline((async () => {
    const chunks: Uint8Array[] = [];
    for (;;) {
      let next: ReadableStreamReadResult<Uint8Array>;
      try { next = await reader.read(); }
      catch (error) { expect(error).toBeInstanceOf(Error); return Buffer.concat(chunks); }
      expect(next.done, "public body must REJECT, never cleanly end with truncated bytes").toBe(false);
      chunks.push(next.value!);
      expect(chunks.reduce((size, chunk) => size + chunk.byteLength, 0)).toBeLessThanOrEqual(N);
    }
  })(), "public body must fail, not hang");
}

describe("opt-in custom ASGI streaming on real uvicorn", () => {
  it.each(["front", "agent"] as const)("A1: %s delivers the first SSE event before gated EOF through one middleware chain", async mode => {
    const root = await project();
    const s = await serve(root, mode);
    const response = await s.get("/sse?id=early");
    expect(response.status).toBe(200);
    expect(response.headers.get("content-type")).toContain("text/event-stream");
    expect(response.headers.get("content-length")).toBeNull();
    expect(response.headers.get("x-middleware")).toBe("once");
    expect(response.headers.get("x-content-type-options")).toBe("nosniff");
    const reader = response.body!.getReader();
    expect((await prefix(reader, FIRST.length)).toString()).toBe(FIRST);
    expect((await importUserModule("./routes.mjs", root)).calls).toEqual(["in", "out"]);
    if (mode === "front") expect(s.admissions()).toBe(1);
    expect(await state(s.get, "early")).toMatchObject({ exists: true, eof: false, released: false, disconnected: false });
    await state(s.get, "early", true);
    expect((await remainder(reader)).toString()).toBe("data: last\n\n");
  }, 30_000);

  it("A4: public abort marks the upstream ASGI disconnect within TWO SECONDS and preserves the child", async () => {
    const s = await serve(await project());
    const pid = await healthy(s.get);
    const client = new AbortController();
    const response = await s.get("/sse?id=abort", { signal: client.signal });
    const reader = response.body!.getReader();
    expect((await prefix(reader, FIRST.length)).toString()).toBe(FIRST);
    expect(await state(s.get, "abort")).toMatchObject({ disconnected: false, released: false, eof: false });
    const abortedAt = performance.now();
    client.abort();
    const observed = await waitState(s.get, "abort", value => value.disconnected, 2_000);
    expect(performance.now() - abortedAt, "disconnect marker observed within 2000 ms of the PUBLIC abort").toBeLessThanOrEqual(2_000);
    expect(observed).toMatchObject({ pid, disconnected: true, released: false, eof: false });
    await failedBody(reader);
    await healthy(s.get, pid);
    const sibling = (await s.get("/sse?id=sibling")).body!.getReader();
    expect((await prefix(sibling, FIRST.length)).toString()).toBe(FIRST);
    await state(s.get, "sibling", true);
    expect((await remainder(sibling)).toString()).toBe("data: last\n\n");
    expect((await state(s.get, "sibling")).pid).toBe(pid);
  }, 25_000);

  it.each([N - 1, N])("A5: exactly %i bytes followed by real EOF succeeds", async size => {
    const s = await serve(await project());
    const response = await s.get(`/exact?id=exact&size=${size}&chunk=4096`);
    expect(response.status).toBe(200);
    const body = Buffer.from(await deadline(response.arrayBuffer(), "exact bound EOF"));
    expect(body).toEqual(Buffer.alloc(size, 128));
    expect(await state(s.get, "exact")).toMatchObject({ eof: true, generated: size });
  }, 20_000);

  it.each(["finite", "endless"])("A5: %s overflow after headers REJECTS public reads, never silently truncates", async kind => {
    const s = await serve(await project());
    const pid = await healthy(s.get);
    const response = await s.get(`/overflow?id=overflow&chunk=65536${kind === "finite" ? `&size=${N + 1}` : ""}`);
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    const early = await prefix(reader, 1);
    expect(early.length).toBeGreaterThan(0);
    const tail = await failedBody(reader);
    const received = Buffer.concat([early, tail]);
    expect(received.length).toBeLessThanOrEqual(N);
    expect(received.every(byte => byte === 120), "no replacement JSON is appended").toBe(true);
    expect(await waitState(s.get, "overflow", value => value.disconnected && value.generator_closed)).toMatchObject({ eof: false, released: false, pid });
    await healthy(s.get, pid);
  }, 20_000);

  it("A5: overflow consumed by middleware BEFORE public headers returns the fixed 500 limit error", async () => {
    const s = await serve(await project({ stream: true }, "eager"));
    const pid = await healthy(s.get);
    const response = await s.get(`/overflow?id=eager&size=${N + 1}`);
    expect(response.status).toBe(500);
    expect(await deadline(response.json(), "fixed pre-header limit error")).toMatchObject({ error: {
      code: "custom_http_stream_limit", message: "Custom HTTP stream exceeded 1048576 bytes"
    } });
    expect(await waitState(s.get, "eager", value => value.disconnected)).toMatchObject({ eof: false, pid });
    await healthy(s.get, pid);
  }, 20_000);

  it("A6: a broken stream exposes the first event, then fails body consumption without appended JSON", async () => {
    const s = await serve(await project());
    const pid = await healthy(s.get);
    const response = await s.get("/broken-stream?id=broken");
    expect(response.status).toBe(200);
    const reader = response.body!.getReader();
    expect((await prefix(reader, FIRST.length)).toString()).toBe(FIRST);
    expect(await state(s.get, "broken")).toMatchObject({ failed: false, released: false });
    await state(s.get, "broken", true);
    expect((await failedBody(reader)).length).toBe(0);
    expect(await waitState(s.get, "broken", value => value.failed && value.generator_closed)).toMatchObject({ eof: false, pid });
    await healthy(s.get, pid);
  }, 20_000);

  it.each(["upstream", "bearer"])("A7: withholds a %s protected token across gated ASGI chunks", async kind => {
    const s = await serve(await project());
    const pid = await healthy(s.get);
    const secret = kind === "upstream" ? upstreamToken : s.token;
    for (const split of [1, Math.floor(secret.length / 2), secret.length - 1]) {
      const id = `split-${split}`;
      const response = await s.get(`/split-secret?id=${id}&split=${split}`, { headers: { "x-fixture-secret": secret } });
      expect(response.status).toBe(200);
      const reader = response.body!.getReader();
      const safe = await prefix(reader, "data: safe\n\n".length);
      expect(safe.toString(), "even the partial token must remain withheld before the gate").toBe("data: safe\n\n");
      expect(await waitState(s.get, id, value => value.sent >= safe.length + split)).toMatchObject({ released: false, eof: false });
      await state(s.get, id, true);
      expect((await failedBody(reader)).length).toBe(0);
      await waitState(s.get, id, value => value.disconnected && value.generator_closed);
    }
    await healthy(s.get, pid);
  }, 30_000);

  it("HEAD completes without waiting for a gated SSE body", async () => {
    const s = await serve(await project());
    const pid = await healthy(s.get);
    const response = await s.get("/sse?id=head", { method: "HEAD" });
    expect(response.status).toBe(200);
    expect(await deadline(response.text(), "bodyless HEAD")).toBe("");
    expect(await waitState(s.get, "head", value => value.disconnected)).toMatchObject({ eof: false, released: false });
    await healthy(s.get, pid);
  }, 20_000);

  it.each([{}, { stream: false }])("buffered ASGI control %j retains length and generic overflow rejection", async extra => {
    const s = await serve(await project(extra));
    const response = await s.get("/query?q=a%2Fb&repeat=1&repeat=2");
    const expected = Buffer.concat([Buffer.from([0, 128, 255]), Buffer.from("query:q=a%2Fb&repeat=1&repeat=2")]);
    expect(response.status).toBe(207);
    expect(response.headers.get("content-length")).toBe(String(expected.length));
    expect(Buffer.from(await deadline(response.arrayBuffer(), "buffered body"))).toEqual(expected);
    const overflow = await s.get("/overflow?id=buffered");
    expect(overflow.status).toBe(500);
    expect(await deadline(overflow.json(), "buffered generic error")).toMatchObject({ error: {
      code: "custom_http_error", message: "Custom HTTP request failed"
    } });
    await healthy(s.get);
  }, 20_000);

  it.each(["true", 1, null, {}])("nonboolean ASGI stream %j fails before starting Python", async stream => {
    const root = await project({ stream });
    await expect(deadline(createCustomMount(root), "invalid startup")).rejects.toThrow(/^Invalid custom HTTP configuration$/);
    expect(existsSync(path.join(root, "fixture-pid"))).toBe(false);
  }, 20_000);
});
