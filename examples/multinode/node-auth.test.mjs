// Bearer-token auth and optional TLS for the reference multinode node.
// Synthetic tokens and a throwaway self-signed cert are generated here; SQLite is the control plane,
// so no Docker or Postgres is needed. Run: node --test examples/multinode/node-auth.test.mjs
import assert from "node:assert/strict";
import { execFileSync, spawn } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import https from "node:https";
import os from "node:os";
import path from "node:path";
import { after, describe, it } from "node:test";
import { fileURLToPath } from "node:url";

const HERE = path.dirname(fileURLToPath(import.meta.url));
const NODE_SCRIPT = path.join(HERE, "node.mjs");
const workDir = mkdtempSync(path.join(os.tmpdir(), "omega-node-auth-"));
const children = [];
after(() => {
  for (const child of children) child.kill("SIGKILL");
  rmSync(workDir, { recursive: true, force: true });
});

// Resolves with the exit code, or "still-running" if the node did not refuse within the window.
const refused = (n, ms = 4_000) =>
  Promise.race([n.exited, new Promise((resolve) => setTimeout(() => resolve("still-running"), ms))]);

let counter = 0;
function start({ env = {}, args = [] } = {}) {
  counter += 1;
  const id = `auth-node-${counter}`;
  const child = spawn(process.execPath, [NODE_SCRIPT, ...args], {
    env: {
      PATH: process.env.PATH,
      OMEGA_NODE_ID: id,
      OMEGA_PORT: "0",
      OMEGA_LEASE_SQLITE: path.join(workDir, `lease-${id}.db`),
      OMEGA_STATE_DIR: path.join(workDir, `state-${id}`),
      ...env
    },
    stdio: ["ignore", "pipe", "pipe"]
  });
  children.push(child);
  const rec = { child, out: "", err: "", exited: null };
  child.stdout.setEncoding("utf8");
  child.stderr.setEncoding("utf8");
  child.stdout.on("data", (c) => (rec.out += c));
  child.stderr.on("data", (c) => (rec.err += c));
  const exited = new Promise((resolve) => child.on("exit", (code) => { rec.exited = code; resolve(code); }));
  const ready = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`no ready line: ${rec.err}`)), 20_000);
    const poll = setInterval(() => {
      const line = rec.out.split("\n").find((l) => l.startsWith("OMEGA_NODE_READY "));
      if (line) { clearInterval(poll); clearTimeout(timer); resolve(JSON.parse(line.slice(17))); }
    }, 25);
    exited.then(() => { clearInterval(poll); clearTimeout(timer); reject(new Error(`exited ${rec.exited}: ${rec.err}`)); });
  });
  ready.catch(() => {});
  return { rec, ready, exited };
}

const post = (port, tenant, headers = {}) =>
  fetch(`http://127.0.0.1:${port}/tenants/${tenant}/work`, {
    method: "POST",
    headers: { "content-type": "application/json", ...headers },
    body: JSON.stringify({ marker: "x" })
  });

describe("multinode node authentication", () => {
  it("a node bound to a non-loopback address refuses to start without a node token", async () => {
    const n = start({ env: { OMEGA_BIND_HOST: "0.0.0.0" } });
    const code = await refused(n);
    assert.notEqual(code, "still-running", "node started without a token on a non-loopback address");
    assert.notEqual(code, 0);
    assert.match(n.rec.err, /OMEGA_NODE_TOKEN/);
    assert.equal(n.rec.out.includes("OMEGA_NODE_READY"), false);
  });

  it("a request without the bearer token is refused 401 and changes no lease", async () => {
    const token = randomBytes(16).toString("hex");
    const n = start({ env: { OMEGA_NODE_TOKEN: token } });
    const { port } = await n.ready;
    const denied = await post(port, "acme");
    assert.equal(denied.status, 401);
    assert.match(denied.headers.get("www-authenticate") ?? "", /Bearer/i);
    const owned = await fetch(`http://127.0.0.1:${port}/owned`);
    assert.equal(owned.status, 401);
    const journal = await fetch(`http://127.0.0.1:${port}/tenants/acme/journal`);
    assert.equal(journal.status, 401);
    // with the token: no lease was taken by the refused call, and the call works
    const ok = { authorization: `Bearer ${token}` };
    const before = await (await fetch(`http://127.0.0.1:${port}/owned`, { headers: ok })).json();
    assert.deepEqual(before.tenants, []);
    const accepted = await post(port, "acme", ok);
    assert.equal(accepted.status, 200);
    // healthz stays open for probes
    assert.equal((await fetch(`http://127.0.0.1:${port}/healthz`)).status, 200);
  });

  it("a wrong token is refused", async () => {
    const token = randomBytes(16).toString("hex");
    const n = start({ env: { OMEGA_NODE_TOKEN: token } });
    const { port } = await n.ready;
    for (const bad of [`Bearer ${token}x`, `Bearer ${token.slice(1)}`, "Bearer ", token, "Basic abc"]) {
      const res = await post(port, "acme", { authorization: bad });
      assert.equal(res.status, 401, bad);
    }
    assert.equal(n.rec.out.includes(token) || n.rec.err.includes(token), false, "token must never be logged");
  });

  it("loopback without a token still works for the one-host quickstart", async () => {
    const n = start();
    const { port } = await n.ready;
    assert.equal((await post(port, "acme")).status, 200);
  });

  it("the token never appears in logs, the ready line, or healthz", async () => {
    const token = randomBytes(16).toString("hex");
    const n = start({ env: { OMEGA_NODE_TOKEN: token } });
    const { port } = await n.ready;
    await post(port, "acme", { authorization: "Bearer nope" });
    const health = await (await fetch(`http://127.0.0.1:${port}/healthz`)).text();
    assert.equal(health.includes(token) || n.rec.out.includes(token) || n.rec.err.includes(token), false);
  });
});

describe("multinode node TLS", () => {
  const certDir = mkdtempSync(path.join(workDir, "cert-"));
  const key = path.join(certDir, "key.pem");
  const cert = path.join(certDir, "cert.pem");
  execFileSync("openssl", ["req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", key, "-out", cert,
    "-days", "1", "-subj", "/CN=localhost", "-addext", "subjectAltName=DNS:localhost,IP:127.0.0.1"], { stdio: "ignore" });

  const get = (port, p, headers, ca) =>
    new Promise((resolve, reject) => {
      const req = https.request({ host: "127.0.0.1", port, path: p, headers, ca, servername: "localhost" }, (res) => {
        let body = ""; res.on("data", (c) => (body += c)); res.on("end", () => resolve({ status: res.statusCode, body }));
      });
      req.on("error", reject); req.end();
    });

  it("with a cert and key the node serves HTTPS, and a client given the CA connects", async () => {
    const token = randomBytes(16).toString("hex");
    const n = start({ env: { OMEGA_NODE_TOKEN: token }, args: ["--tls-cert", cert, "--tls-key", key] });
    const ready = await n.ready;
    assert.equal(ready.tls, true);
    const res = await get(ready.port, "/owned", { authorization: `Bearer ${token}` }, readFileSync(cert));
    assert.equal(res.status, 200);
    // a client without the CA refuses the self-signed cert
    await assert.rejects(get(ready.port, "/healthz", {}, undefined));
    // plain http is not served
    await assert.rejects(fetch(`http://127.0.0.1:${ready.port}/healthz`));
  });

  it("TLS can be configured from the environment", async () => {
    const n = start({ env: { OMEGA_NODE_TLS_CERT: cert, OMEGA_NODE_TLS_KEY: key } });
    const ready = await n.ready;
    assert.equal((await get(ready.port, "/healthz", {}, readFileSync(cert))).status, 200);
  });

  it("a cert without a key is refused at startup", async () => {
    const n = start({ args: ["--tls-cert", cert] });
    const code = await refused(n);
    assert.notEqual(code, "still-running", "node started with a cert but no key");
    assert.notEqual(code, 0);
    assert.match(n.rec.err, /tls/i);
  });
});
