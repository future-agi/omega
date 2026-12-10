// The host-side model proxy (fi-security B2): a sandboxed canary gets a model endpoint through ONE named loopback proxy, never
// direct egress. The credential stays on the host; the proxy only forwards to its one upstream, on an allowlist of paths.
// Run: node --test rsi/components/model-proxy.test.mjs
import assert from "node:assert/strict";
import { createServer } from "node:net";
import { request as httpRequest } from "node:http";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, statSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { after, before, test } from "node:test";
import { runSandboxed, sandboxSelfCheck } from "./behaviour-sandbox.mjs";
import { startModelProxy } from "./model-proxy.mjs";

const KEY = "sk-host-only-9a1c7e";
const node = process.execPath;
const seen = [];
// A stand-in for the upstream: records what the proxy sent and answers like a model endpoint.
const fakeFetch = async (url, init) => {
  seen.push({ url: String(url), headers: { ...init.headers }, body: init.body === undefined ? undefined : String(init.body), method: init.method });
  return new Response(JSON.stringify({ ok: true, echo: "reply" }), { status: 200, headers: { "content-type": "application/json" } });
};
const start = (extra = {}) => startModelProxy({
  upstream: "https://models.example.test", allowPaths: ["/v1/chat/completions"], credential: { header: "authorization", value: "Bearer " + KEY },
  fetchImpl: fakeFetch, ...extra
});
const call = (proxy, path, init = {}) => fetch(`http://127.0.0.1:${proxy.port}${path}`, init);

test("PROXY-FORWARDS-ONLY-ALLOWLISTED-PATHS: the named path goes upstream, every other path is refused before any upstream call", async () => {
  seen.length = 0;
  const proxy = await start();
  try {
    const ok = await call(proxy, "/v1/chat/completions", { method: "POST", body: JSON.stringify({ messages: [] }), headers: { "content-type": "application/json" } });
    assert.equal(ok.status, 200);
    assert.equal(seen.length, 1);
    assert.equal(seen[0].url, "https://models.example.test/v1/chat/completions");
    for (const path of ["/v1/other", "/v1/chat/completions/../models", "/v1/chat/completions/x", "//evil.test/v1/chat/completions", "/v1/chat/completions?x=1", "/%2e%2e/v1/chat/completions", "/v1%2fchat/completions", "http://evil.test/v1/chat/completions"]) {
      // The raw request target, as a client that does not normalise it would send it (fetch would rewrite %2e%2e and ..).
      const status = await new Promise((done, fail) => {
        const req = httpRequest({ host: "127.0.0.1", port: proxy.port, path, method: "POST" }, (res) => { res.resume(); done(res.statusCode); });
        req.on("error", fail); req.end("{}");
      });
      assert.equal(status, 403, path);
    }
    assert.equal(seen.length, 1, "refusals never reach the upstream");
  } finally { await proxy.close(); }
});

test("PROXY-CREDENTIAL-HOST-ONLY: the host's credential is added upstream; a caller's own authorization and host headers are dropped", async () => {
  seen.length = 0;
  const proxy = await start();
  try {
    const response = await call(proxy, "/v1/chat/completions", { method: "POST", body: "{}", headers: { authorization: "Bearer caller-key", host: "evil.test", "x-api-key": "caller" } });
    const text = await response.text();
    assert.equal(seen[0].headers.authorization, "Bearer " + KEY);
    assert.ok(!Object.keys(seen[0].headers).some((name) => /^(host|x-api-key)$/i.test(name)));
    assert.ok(!text.includes(KEY) && !JSON.stringify(proxy.stats()).includes(KEY), "the credential is never in an answer or in the stats");
  } finally { await proxy.close(); }
});

test("PROXY-CAPS: an oversized request, an oversized reply and too many requests are refused with fixed statuses", async () => {
  const big = async () => new Response("x".repeat(5000), { status: 200 });
  const proxy = await start({ maxRequestBytes: 100, maxResponseBytes: 1000, maxRequests: 2, fetchImpl: big });
  try {
    assert.equal((await call(proxy, "/v1/chat/completions", { method: "POST", body: "y".repeat(500) })).status, 413);
    assert.equal((await call(proxy, "/v1/chat/completions", { method: "POST", body: "{}" })).status, 502, "a reply over the cap is not passed on");
    assert.equal((await call(proxy, "/v1/chat/completions", { method: "POST", body: "{}" })).status, 429, "the request budget is spent");
  } finally { await proxy.close(); }
});

test("PROXY-LOOPBACK-ONLY-AND-HTTPS-UPSTREAM: it listens on 127.0.0.1, and an upstream that is not https or carries credentials is refused at start", async () => {
  const proxy = await start();
  try { assert.equal(proxy.host, "127.0.0.1"); assert.ok(proxy.port > 0); } finally { await proxy.close(); }
  for (const upstream of ["http://models.example.test", "https://user:pw@models.example.test", "https://models.example.test/base?x=1", "not a url"]) {
    await assert.rejects(() => start({ upstream }), /upstream/, upstream);
  }
});

test("PROXY-ON-UNIX-SOCKET: with socketPath the proxy listens on one unix socket (mode 0600) and no TCP port", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mp-")));
  const socketPath = join(root, "proxy.sock");
  const proxy = await start({ socketPath });
  try {
    assert.equal(proxy.socketPath, socketPath);
    assert.equal(proxy.port, undefined);
    assert.equal(statSync(socketPath).mode & 0o777, 0o600);
  } finally { await proxy.close(); rmSync(root, { recursive: true, force: true }); }
});

test("SANDBOX-REACHES-ONLY-THE-PROXY-SOCKET: a sandboxed candidate reaches the proxy over its unix socket, no TCP port at all, and never sees the credential", async () => {
  assert.ok(sandboxSelfCheck().available, "NOT_RUN: Landlock ABI >= 4 and python3 are required");
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mp-")));
  const code = join(root, "code");
  mkdirSync(code);
  const other = createServer((socket) => socket.end("other")).listen(0, "127.0.0.1");
  await new Promise((done) => other.once("listening", done));
  let proxy;
  // A raw unix-socket client (node's HTTP client and fetch load a WebAssembly parser a sandbox's RLIMIT_AS can refuse; a lane runner that
  // uses fetch needs a larger `limits.memoryBytes`).
  const unix = `import {connect} from "node:net";
const socket = connect({path: process.env.CANARY_MODEL_SOCKET});
let text = "";
socket.on("connect", () => socket.write("POST /v1/chat/completions HTTP/1.1\\r\\nhost: x\\r\\ncontent-length: 2\\r\\nconnection: close\\r\\n\\r\\n{}"));
socket.on("data", (c) => text += c);
socket.on("close", () => console.log("STATUS", text.split(" ")[1], text));
socket.on("error", (e) => { console.error("connect " + e.code); process.exit(3); });
console.log("ENV-KEYS", Object.keys(process.env).join(","));`;
  const tcp = (port) => `import {connect} from "node:net"; const s = connect({host: "127.0.0.1", port: ${port}}); s.on("error", (e) => { console.error("connect " + e.code); process.exit(3); }); s.on("connect", () => console.log("CONNECTED"));`;
  try {
    writeFileSync(join(code, "viaproxy.mjs"), unix);
    const viaProxy = await runSandboxed({ argv: [node, join(code, "viaproxy.mjs")], cwd: code, codeRoots: [code], modelStub: async (socketPath) => (proxy = await start({ socketPath })), tmpParent: root });
    assert.equal(viaProxy.verdict, "ok", viaProxy.stderr);
    assert.match(viaProxy.stdout, /STATUS 200/);
    assert.ok(!viaProxy.stdout.includes(KEY) && !viaProxy.stderr.includes(KEY));
    assert.ok(!viaProxy.stdout.includes("CANARY_MODEL_PORT"));
    writeFileSync(join(code, "direct.mjs"), tcp(other.address().port));
    const direct = await runSandboxed({ argv: [node, join(code, "direct.mjs")], cwd: code, codeRoots: [code], modelStub: async (socketPath) => start({ socketPath }), tmpParent: root });
    assert.equal(direct.verdict, "sandbox_denied: network", "a TCP connect to any port is refused");
    const none = await runSandboxed({ argv: [node, join(code, "viaproxy.mjs")], cwd: code, codeRoots: [code], tmpParent: root });
    assert.notEqual(none.verdict, "ok", "without a model stub there is no socket to reach");
  } finally { other.close(); rmSync(root, { recursive: true, force: true }); }
});

test("SANDBOX-NO-TCP-EXCEPTION: connectPorts is gone; any value but none is sandbox_unavailable (never an open network)", async () => {
  const root = realpathSync(mkdtempSync(join(tmpdir(), "mp-")));
  try {
    for (const connectPorts of [[8080], [80], [8080, 8081], [1.5]]) {
      const r = await runSandboxed({ argv: [node, "-e", "1"], cwd: root, codeRoots: [], connectPorts, tmpParent: root });
      assert.equal(r.verdict, "sandbox_unavailable: connectPorts", JSON.stringify(connectPorts));
      assert.equal(r.ran, false);
    }
  } finally { rmSync(root, { recursive: true, force: true }); }
});
