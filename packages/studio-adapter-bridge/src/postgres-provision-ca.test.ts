// The admin connection can verify the database server against a Postgres-only CA file (`caPath`). The server here is a stand-in
// that speaks the Postgres SSLRequest, then a TLS handshake, and records whether the handshake completed. It is not a Postgres
// server: the proof is the handshake outcome, the TLS options the worker builds, and the scope of the trust.
import { execFileSync, spawn, spawnSync } from "node:child_process";
import { chmodSync, existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, writeFileSync } from "node:fs";
import { createRequire } from "node:module";
import https from "node:https";
import net from "node:net";
import path from "node:path";
import tls from "node:tls";
import { fileURLToPath } from "node:url";
import { afterAll, afterEach, beforeAll, describe, expect, it } from "vitest";
import * as provision from "./postgres-provision.js";

const PACKAGE = path.resolve(fileURLToPath(new URL("..", import.meta.url)));
const refusedMessage = "bridge postgres provisioning failed: config_refused";
const KEY = "node-provision-hmac-key-0123456789abcdef";
const DEPLOYMENT = "/srv/deployments/ca-one";
const cleanups: Array<() => Promise<void> | void> = [];
// The test setup puts a sign-in guard in NODE_OPTIONS, and the test worker starts with flags in process.execArgv; the module refuses to run with either
// launch channel set. This file runs the module without them and restores them afterwards. The cases that name a channel set their own value in a child process.
const savedNodeOptions = process.env.NODE_OPTIONS, savedExecArgv = process.execArgv;
beforeAll(() => { delete process.env.NODE_OPTIONS; process.execArgv = []; });
afterAll(() => { if (savedNodeOptions === undefined) delete process.env.NODE_OPTIONS; else process.env.NODE_OPTIONS = savedNodeOptions; process.execArgv = savedExecArgv; });
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

interface Secrets { readonly adminUriPath: string; readonly keyPath: string; readonly caPath?: string }
interface ControlPlane {
  provisionDeploymentPostgres(input: Secrets & { readonly deploymentId: string; readonly uriOut: string }): Promise<unknown>;
  eraseDeploymentPostgres(input: Secrets & { readonly deploymentId: string }): Promise<unknown>;
}
// The control plane is the server-only subpath module ("@omega/studio-adapter-bridge/postgres-provision"); the bridge index no longer exports it.
const plane = provision as unknown as ControlPlane;

function scratch(): string {
  const root = mkdtempSync(path.join(PACKAGE, ".omega-pg-ca-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  return root;
}
function file(root: string, name: string, text: string | Buffer, mode = 0o600): string {
  const target = path.join(root, name);
  writeFileSync(target, text, { mode });
  chmodSync(target, mode);
  return target;
}
const openssl = (cwd: string, ...args: string[]): void => { execFileSync("openssl", args, { cwd, stdio: "ignore" }); };

/** A test CA, and a server certificate it signs for `san`. Keys stay in the scratch directory. */
function pki(root: string, label: string, san: string): { caPem: string; certPem: string; keyPem: string } {
  const dir = path.join(root, label); mkdirSync(dir);
  openssl(dir, "req", "-x509", "-newkey", "rsa:2048", "-nodes", "-keyout", "ca.key", "-out", "ca.pem", "-subj", `/CN=test-ca-${label}`, "-days", "2");
  openssl(dir, "req", "-newkey", "rsa:2048", "-nodes", "-keyout", "server.key", "-out", "server.csr", "-subj", "/CN=test-server");
  writeFileSync(path.join(dir, "ext.cnf"), `subjectAltName=${san}\n`);
  openssl(dir, "x509", "-req", "-in", "server.csr", "-CA", "ca.pem", "-CAkey", "ca.key", "-CAcreateserial", "-out", "server.pem", "-days", "2", "-extfile", "ext.cnf");
  const read = (name: string): string => readFileSync(path.join(dir, name), "utf8");
  return { caPem: read("ca.pem"), certPem: read("server.pem"), keyPem: read("server.key") };
}

/** Answers the Postgres SSLRequest with `S`, runs a TLS handshake with `cert`, and counts completed and failed handshakes. */
async function standIn(cert: { certPem: string; keyPem: string }): Promise<{ port: number; secure: () => number; failed: () => number }> {
  let secure = 0, failed = 0;
  const server = net.createServer(socket => {
    socket.once("data", () => {
      socket.write("S");
      const wrapped = new tls.TLSSocket(socket, { isServer: true, key: cert.keyPem, cert: cert.certPem });
      wrapped.on("secure", () => { secure += 1; wrapped.destroy(); });
      wrapped.on("error", () => { failed += 1; });
    });
    socket.on("error", () => undefined);
  });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { port: (server.address() as net.AddressInfo).port, secure: () => secure, failed: () => failed };
}
const settle = (): Promise<void> => new Promise(resolve => setTimeout(resolve, 300));
function inputs(root: string, host: string, port: number, mode: string, caPath: string | undefined): Secrets & { deploymentId: string; uriOut: string } {
  return {
    adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@${host}:${port}/postgres?sslmode=${mode}&connect_timeout=3`),
    keyPath: file(root, "key", KEY), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri"), ...(caPath === undefined ? {} : { caPath })
  };
}

describe("the admin connection's Postgres-only CA file", () => {
  it("NODE-CA-FILE-VERIFY-FULL: with caPath and verify-full the handshake completes against a certificate that CA signed", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost,IP:127.0.0.1"), seen = await standIn(good);
    const caPath = file(root, "ca.pem", good.caPem, 0o644);
    await plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", caPath)).catch(() => undefined);
    await settle();
    expect(seen.secure(), "a completed TLS handshake").toBe(1);
    expect(seen.failed()).toBe(0);
    await plane.eraseDeploymentPostgres({ ...inputs(root, "localhost", seen.port, "verify-full", caPath), uriOut: undefined } as unknown as Parameters<ControlPlane["eraseDeploymentPostgres"]>[0]).catch(() => undefined);
    await settle();
    expect(seen.secure(), "erase uses the CA too").toBe(2);
  });

  it("NODE-CA-FILE-WRONG-CA: a certificate signed by another CA is refused", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), other = pki(root, "other", "DNS:localhost"), seen = await standIn(other);
    const caPath = file(root, "ca.pem", good.caPem, 0o644);
    const wrongInput = inputs(root, "localhost", seen.port, "verify-full", caPath);
    await expect(plane.provisionDeploymentPostgres(wrongInput)).rejects.toMatchObject({ code: "database_unreachable" });
    await settle();
    expect(seen.secure()).toBe(0);
    expect(existsSync(wrongInput.uriOut), "uriOut is absent").toBe(false);
  });

  it("NODE-CA-FILE-WRONG-HOSTNAME: a certificate for another name is refused", async () => {
    const root = scratch(), wrong = pki(root, "wrong", "DNS:other.example"), seen = await standIn(wrong);
    const caPath = file(root, "ca.pem", wrong.caPem, 0o644);
    await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", caPath))).rejects.toMatchObject({ code: "database_unreachable" });
    await settle();
    expect(seen.secure()).toBe(0);
  });

  it("NODE-CA-FILE-NO-DEFAULT-CAS: the options built for the worker carry exactly the file's certificates", () => {
    const source = (provision as unknown as { WORKER_SSL_MAPPING_SOURCE?: string }).WORKER_SSL_MAPPING_SOURCE;
    expect(typeof source).toBe("string");
    const mapping = new Function(`${source}; return sslOptionFor;`)() as (mode: unknown, ca?: unknown) => { ca?: string[]; rejectUnauthorized?: boolean; checkServerIdentity?: unknown };
    const root = scratch(), material = pki(root, "one", "DNS:localhost");
    const options = mapping("verify-full", [material.caPem]);
    expect(options.ca).toEqual([material.caPem]);
    expect(options.rejectUnauthorized).toBe(true);
    expect(options.checkServerIdentity, "the default hostname check stays").toBeUndefined();
    for (const root of tls.rootCertificates.slice(0, 5)) expect(options.ca).not.toContain(root);
    expect(options.ca).toHaveLength(1);
    expect(() => mapping("require", [material.caPem])).toThrow();
    expect(mapping("verify-full")).toEqual({ rejectUnauthorized: true });
  });

  it("NODE-CA-FILE-CHECKS: a file that fails any check is config_refused and nothing connects", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), seen = await standIn(good);
    const cert = good.caPem;
    const refused: Record<string, string> = {};
    refused["symlink"] = (() => { const real = file(root, "real.pem", cert, 0o644), link = path.join(root, "link.pem"); symlinkSync(real, link); return link; })();
    refused["group-writable"] = file(root, "gw.pem", cert, 0o664);
    refused["other-writable"] = file(root, "ow.pem", cert, 0o646);
    refused["oversize"] = file(root, "big.pem", `${cert}${"\n".repeat(70 * 1024)}`, 0o644);
    refused["private key"] = file(root, "key.pem", `${cert}${good.keyPem}`, 0o644);
    refused["garbage outside the blocks"] = file(root, "garbage.pem", `junk\n${cert}`, 0o644);
    refused["unparsable block"] = file(root, "bad.pem", "-----BEGIN CERTIFICATE-----\nAAAA\n-----END CERTIFICATE-----\n", 0o644);
    refused["no certificate"] = file(root, "empty.pem", "", 0o644);
    refused["relative path"] = "ca.pem";
    const wide = path.join(root, "wide"); mkdirSync(wide); chmodSync(wide, 0o775);
    refused["group-writable parent"] = file(wide, "ca.pem", cert, 0o644);
    const grand = path.join(root, "grand"), inner = path.join(grand, "inner"); mkdirSync(grand); mkdirSync(inner); chmodSync(inner, 0o700); chmodSync(grand, 0o775);
    refused["group-writable grandparent"] = file(inner, "ca.pem", cert, 0o644);
    const real = path.join(root, "real"); mkdirSync(real); chmodSync(real, 0o700); file(real, "ca.pem", cert, 0o644);
    const open = path.join(root, "open"); mkdirSync(open); chmodSync(open, 0o775); symlinkSync(real, path.join(open, "link"));
    refused["symlinked directory component inside a group-writable directory"] = path.join(open, "link", "ca.pem");
    for (const [name, caPath] of Object.entries(refused)) {
      await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", caPath)), name).rejects.toMatchObject({ message: refusedMessage });
      await expect(plane.eraseDeploymentPostgres({ ...inputs(root, "localhost", seen.port, "verify-full", caPath), uriOut: undefined } as unknown as Parameters<ControlPlane["eraseDeploymentPostgres"]>[0]), name).rejects.toMatchObject({ message: refusedMessage });
    }
    await settle();
    expect(seen.secure() + seen.failed()).toBe(0);
  });

  it("NODE-CA-FILE-SPECIAL-BITS: a CA file with the setuid, setgid or sticky bit set is refused and nothing connects", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), seen = await standIn(good);
    for (const [name, mode, bits] of [["setuid", 0o4644, 0o4000], ["setgid", 0o2644, 0o2000], ["sticky", 0o1644, 0o1000]] as const) {
      const made = file(root, `${name}.pem`, good.caPem, 0o644);
      chmodSync(made, mode);
      expect(statSync(made).mode & bits, `the ${name} bit is set on the fixture`).toBe(bits);
      await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", made)), name).rejects.toMatchObject({ message: refusedMessage });
    }
    await settle();
    expect(seen.secure() + seen.failed()).toBe(0);
  });

  it("NODE-CA-PATH-HOP-BY-HOP: a two-hop link chain whose middle hop sits in a group-writable directory is refused and nothing connects; the same chain in trusted directories connects", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), seen = await standIn(good);
    const chain = (label: string, middleMode: number): string => {
      const base = path.join(root, label), x = path.join(base, "x"), p = path.join(base, "p"), m = path.join(base, "m"), n = path.join(m, "n");
      for (const directory of [base, x, p, m, n]) { mkdirSync(directory); chmodSync(directory, 0o700); }
      file(n, "ca.pem", good.caPem, 0o644);
      symlinkSync(n, path.join(p, "q"));
      symlinkSync(path.join(p, "q"), path.join(x, "l"));
      chmodSync(p, middleMode);
      return path.join(x, "l", "ca.pem");
    };
    const refusedPath = chain("open-middle", 0o770);
    expect(statSync(path.join(root, "open-middle", "p")).mode & 0o020, "the middle directory is group-writable").toBe(0o020);
    await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", refusedPath))).rejects.toMatchObject({ message: refusedMessage });
    await expect(plane.eraseDeploymentPostgres({ ...inputs(root, "localhost", seen.port, "verify-full", refusedPath), uriOut: undefined } as unknown as Parameters<ControlPlane["eraseDeploymentPostgres"]>[0])).rejects.toMatchObject({ message: refusedMessage });
    await settle();
    expect(seen.secure() + seen.failed(), "nothing connects").toBe(0);
    await plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", chain("trusted-middle", 0o700))).catch(() => undefined);
    await settle();
    expect(seen.secure(), "guard: the trusted chain completes a handshake").toBe(1);
  });

  it("NODE-CA-PATH-HOP-LIMIT: a link chain of 40 hops connects and a chain of 41 hops is refused with nothing connected (the kernel's ELOOP and the module's own count agree at 40)", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), seen = await standIn(good);
    const real = path.join(root, "real"); mkdirSync(real); chmodSync(real, 0o700); file(real, "ca.pem", good.caPem, 0o644);
    const hops = path.join(root, "hops"); mkdirSync(hops); chmodSync(hops, 0o700);
    let target = real;
    for (let index = 0; index < 40; index += 1) { const link = path.join(hops, `h${index}`); symlinkSync(target, link); target = link; }
    await plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", path.join(target, "ca.pem"))).catch(() => undefined);
    await settle();
    expect(seen.secure(), "40 hops: the count allows the kernel's own limit, so the handshake completes").toBe(1);
    const over = path.join(hops, "h40"); symlinkSync(target, over);
    await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", path.join(over, "ca.pem")))).rejects.toMatchObject({ message: refusedMessage });
    await settle();
    expect(seen.secure() + seen.failed(), "41 hops: nothing more connects").toBe(1);
  });

  it.skipIf(process.geteuid?.() !== 0)("NODE-CA-FILE-OTHER-OWNER: a CA file chowned to another uid is refused (runs as root only: chown needs it)", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), seen = await standIn(good);
    const caPath = file(root, "ca.pem", good.caPem, 0o644);
    execFileSync("chown", ["12345:12345", caPath]);
    await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", caPath))).rejects.toMatchObject({ message: refusedMessage });
    await settle();
    expect(seen.secure() + seen.failed()).toBe(0);
  });

  it("NODE-CA-FILE-NOT-GLOBAL: after a provision with caPath, an unrelated HTTPS client does not trust the CA", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost,IP:127.0.0.1");
    const caPath = file(root, "ca.pem", good.caPem, 0o644);
    const pg = await standIn(good);
    await plane.provisionDeploymentPostgres(inputs(root, "localhost", pg.port, "verify-full", caPath)).catch(() => undefined);
    await settle();
    expect(pg.secure(), "the Postgres connection trusted the CA").toBe(1);
    const web = https.createServer({ key: good.keyPem, cert: good.certPem }, (_request, response) => { response.end("ok"); });
    await new Promise<void>(resolve => web.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise<void>(resolve => web.close(() => resolve())));
    const port = (web.address() as net.AddressInfo).port;
    const get = (ca: string | undefined) => new Promise<string>(resolve => {
      const request = https.get({ host: "localhost", port, path: "/", rejectUnauthorized: true, ...(ca === undefined ? {} : { ca }), agent: false }, response => { response.resume(); resolve("trusted"); });
      request.on("error", error => resolve((error as NodeJS.ErrnoException).code ?? "error"));
    });
    // The control: the same server answers a client that is given the CA, so a failure below is about trust and not about reachability.
    expect(await get(good.caPem), "control: https.get with ca reaches the server").toBe("trusted");
    const outcome = await get(undefined);
    expect(["UNABLE_TO_VERIFY_LEAF_SIGNATURE", "SELF_SIGNED_CERT_IN_CHAIN", "UNABLE_TO_GET_ISSUER_CERT_LOCALLY"], `verification code, got ${outcome}`).toContain(outcome);
  });

  it("NODE-CA-FILE-NEEDS-VERIFY-FULL: caPath with require, disable or no sslmode is refused", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost,IP:127.0.0.1"), seen = await standIn(good);
    const caPath = file(root, "ca.pem", good.caPem, 0o644);
    for (const mode of ["require", "disable"]) {
      await expect(plane.provisionDeploymentPostgres(inputs(root, "127.0.0.1", seen.port, mode, caPath)), mode).rejects.toMatchObject({ message: refusedMessage });
    }
    const unset = { ...inputs(root, "127.0.0.1", seen.port, "require", caPath), adminUriPath: file(root, "unset.uri", `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres`) };
    await expect(plane.provisionDeploymentPostgres(unset), "unset").rejects.toMatchObject({ message: refusedMessage });
    await settle();
    expect(seen.secure() + seen.failed()).toBe(0);
  });

  it("guard: without caPath the connection is made as before, and a self-signed certificate is not trusted with verify-full", async () => {
    const root = scratch(), selfSigned = pki(root, "plain", "DNS:localhost"), seen = await standIn(selfSigned);
    await expect(plane.provisionDeploymentPostgres(inputs(root, "localhost", seen.port, "verify-full", undefined))).rejects.toMatchObject({ code: "database_unreachable" });
    await settle();
    expect(seen.secure()).toBe(0);
  });
});

/** The module as plain JavaScript inside a scratch directory of this package, so a child node process can load it and still resolve `pg` from the package. */
function transpiled(root: string): string {
  const ts = createRequire(import.meta.url)("typescript") as typeof import("typescript");
  const source = readFileSync(path.join(PACKAGE, "src", "postgres-provision.ts"), "utf8");
  const output = ts.transpileModule(source, { compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ES2022 } }).outputText;
  writeFileSync(path.join(root, "provision.mjs"), output);
  writeFileSync(path.join(root, "run.mjs"), `import { provisionDeploymentPostgres } from "./provision.mjs";
const input = JSON.parse(process.argv[2]);
try { await provisionDeploymentPostgres(input); process.stdout.write(JSON.stringify({ ok: true })); }
catch (error) { process.stdout.write(JSON.stringify({ ok: false, code: error.code, message: error.message })); }
`);
  return path.join(root, "run.mjs");
}
/** Runs one provision in a child node process (asynchronously, so the stand-in in this process keeps answering) and returns what it printed; `timedOut` when it did not finish. */
function inChild(root: string, input: object, env: Record<string, string>, timeoutMs: number, execArgv: readonly string[] = []): Promise<{ timedOut: boolean; stderr: string; answer: { ok?: boolean; code?: string; message?: string } | undefined }> {
  return new Promise(resolve => {
    const child = spawn(process.execPath, [...execArgv, transpiled(root), JSON.stringify(input)], { env: { PATH: process.env.PATH ?? "", ...env }, stdio: ["ignore", "pipe", "pipe"] });
    let out = "", err = "", timedOut = false;
    child.stdout.on("data", chunk => { out += String(chunk); });
    child.stderr.on("data", chunk => { err += String(chunk); });
    const timer = setTimeout(() => { timedOut = true; child.kill("SIGKILL"); }, timeoutMs);
    child.on("close", () => { clearTimeout(timer); resolve({ timedOut, stderr: err, answer: out === "" ? undefined : JSON.parse(out) as { ok?: boolean; code?: string; message?: string } }); });
  });
}

/** A plain TCP listener on 127.0.0.1 that counts every connection it accepts and closes it. */
async function counter(): Promise<{ port: number; connections: () => number }> {
  let count = 0;
  const server = net.createServer(socket => { count += 1; socket.destroy(); });
  await new Promise<void>(resolve => server.listen(0, "127.0.0.1", resolve));
  cleanups.push(() => new Promise<void>(resolve => server.close(() => resolve())));
  return { port: (server.address() as net.AddressInfo).port, connections: () => count };
}
/** The launch channels the module refuses, each as a child process starts with it: the channel's name, its execArgv and its environment, and the value it must not echo. */
function launchChannels(root: string): ReadonlyArray<{ readonly label: string; readonly channel: string; readonly execArgv: readonly string[]; readonly env: Record<string, string>; readonly value: string | undefined }> {
  const conf = file(root, "openssl-sentinel-value-7f3a.cnf", "", 0o644);
  return [
    { label: "execArgv", channel: "execArgv", execArgv: ["--max-old-space-size=313"], env: {}, value: "max-old-space-size" },
    { label: "OPENSSL_CONF set to empty", channel: "OPENSSL_CONF", execArgv: [], env: { OPENSSL_CONF: "" }, value: undefined },
    { label: "OPENSSL_CONF set to a value", channel: "OPENSSL_CONF", execArgv: [], env: { OPENSSL_CONF: conf }, value: "openssl-sentinel-value-7f3a" }
  ];
}

describe("the CA file replaces every default CA, and a special file does not block", () => {
  it("NODE-CA-FILE-NO-NODE-EXTRA-CA-CERTS: with NODE_EXTRA_CA_CERTS naming another CA in the process environment and caPath naming the good CA, a certificate the other CA signed is refused with no completed handshake", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), other = pki(root, "other", "DNS:localhost"), seen = await standIn(other);
    const caPath = file(root, "ca.pem", good.caPem, 0o644), extra = file(root, "extra.pem", other.caPem, 0o644);
    // Control: the child's own trust store does take NODE_EXTRA_CA_CERTS, so the refusal below is the module's doing.
    const trusted = spawnSync(process.execPath, ["-e", `const tls = require("node:tls"); process.stdout.write(String(tls.getCACertificates("default").some(pem => pem === ${JSON.stringify(other.caPem)} || pem.trim() === ${JSON.stringify(other.caPem.trim())})))`],
      { env: { PATH: process.env.PATH ?? "", NODE_EXTRA_CA_CERTS: extra }, encoding: "utf8" });
    expect(trusted.stdout, "control: NODE_EXTRA_CA_CERTS reaches the child's default CAs").toBe("true");
    const run = await inChild(root, inputs(root, "localhost", seen.port, "verify-full", caPath), { NODE_EXTRA_CA_CERTS: extra }, 20_000);
    await settle();
    expect(run.timedOut).toBe(false);
    expect(run.answer?.code).toBe("database_unreachable");
    expect(seen.secure(), "no secure handshake").toBe(0);
  }, 60_000);

  it("NODE-CA-FILE-FIFO-REFUSED: a FIFO at caPath, or at the admin URI path, is refused promptly and does not block the open", async () => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost");
    const fifo = path.join(root, "pipe"); execFileSync("mkfifo", ["-m", "0644", fifo]);
    const secret = path.join(root, "pipe.secret"); execFileSync("mkfifo", ["-m", "0600", secret]);
    const base = inputs(root, "localhost", 1, "verify-full", undefined);
    const caRun = await inChild(root, { ...base, caPath: fifo }, {}, 8_000);
    expect(caRun.timedOut, "the CA open returned").toBe(false);
    expect(caRun.answer?.message).toBe(refusedMessage);
    const adminRun = await inChild(root, { ...base, adminUriPath: secret }, {}, 8_000);
    expect(adminRun.timedOut, "the admin URI open returned").toBe(false);
    expect(adminRun.answer?.message).toBe(refusedMessage);
    expect(good.caPem).toContain("BEGIN CERTIFICATE");
  }, 60_000);
});

describe("the launch-channel tripwire refuses execArgv and OPENSSL_CONF", () => {
  for (const index of [0, 1, 2]) {
    it(`NODE-TRIPWIRE-LAUNCH-CHANNEL-${index + 1}: a child started with the channel set is config_refused and makes zero connections`, async () => {
      const root = scratch(), seen = await counter();
      const one = launchChannels(root)[index]!;
      const input = { adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres?sslmode=disable&connect_timeout=3`), keyPath: file(root, "key", KEY), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") };
      const run = await inChild(root, input, one.env, 20_000, one.execArgv);
      await settle();
      expect(run.timedOut, one.label).toBe(false);
      expect(run.answer?.message, one.label).toBe(refusedMessage);
      expect(seen.connections(), `${one.label}: nothing connects`).toBe(0);
      expect(existsSync(input.uriOut), `${one.label}: nothing is written`).toBe(false);
    }, 60_000);
  }

  it("NODE-TRIPWIRE-STDERR-NAMES-CHANNEL: the refusal writes one fixed stderr line that names the channel and not its value", async () => {
    const root = scratch(), seen = await counter();
    const input = { adminUriPath: file(root, "admin.uri", `postgresql://admin:pw@127.0.0.1:${seen.port}/postgres?sslmode=disable&connect_timeout=3`), keyPath: file(root, "key", KEY), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") };
    const lines = new Set<string>();
    for (const one of launchChannels(root)) {
      const run = await inChild(root, input, one.env, 20_000, one.execArgv);
      const ours = run.stderr.split("\n").filter(line => line.startsWith("bridge postgres provisioning:"));
      expect(ours, `${one.label}: one line`).toHaveLength(1);
      expect(ours[0], one.label).toContain(one.channel);
      if (one.value !== undefined) expect(run.stderr, `${one.label}: the value is not echoed`).not.toContain(one.value);
      lines.add(ours[0]!.replace(one.channel, "<channel>"));
    }
    expect(lines.size, "the line is fixed apart from the channel name").toBe(1);
  }, 120_000);
});

const PYTHON = process.env.OMEGA_BRIDGE_TEST_PYTHON ?? path.join(process.env.HOME ?? "", "py312", "bin", "python");
const pgserverBin = ((): string | undefined => {
  if (!existsSync(PYTHON)) return undefined;
  const found = spawnSync(PYTHON, ["-I", "-c", "import pgserver,pathlib;print(pathlib.Path(pgserver.__file__).parent/'pginstall'/'bin')"], { encoding: "utf8" });
  return found.status === 0 ? found.stdout.trim() : undefined;
})();
if (pgserverBin === undefined) console.warn("NOT_RUN: OMEGA_BRIDGE_TEST_PYTHON must name a venv python with pgserver; the Postgres case of postgres-provision-ca.test.ts is skipped");

describe("a wrong CA against a real TLS Postgres", () => {
  it.skipIf(pgserverBin === undefined)("NODE-CA-FILE-WRONG-CA-LIVE: a server whose certificate another CA signed is refused, uriOut is absent and pg_roles is unchanged; the right CA provisions", { timeout: 240_000 }, async context => {
    const root = scratch(), good = pki(root, "good", "DNS:localhost"), other = pki(root, "other", "DNS:localhost");
    const data = path.join(root, "data"), pwfile = file(root, "pw", "live-admin-password");
    file(root, "server.crt", other.certPem, 0o644); file(root, "server.key", other.keyPem, 0o600);
    const port = await new Promise<number>(resolve => { const probe = net.createServer(); probe.listen(0, "127.0.0.1", () => { const found = (probe.address() as net.AddressInfo).port; probe.close(() => resolve(found)); }); });
    execFileSync(path.join(pgserverBin!, "initdb"), ["-D", data, "-U", "admin", `--pwfile=${pwfile}`, "--auth=scram-sha-256"], { stdio: "ignore" });
    try {
      execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", data, "-o", `-c listen_addresses=127.0.0.1 -p ${port} -c unix_socket_directories=${root} -c ssl=on -c ssl_cert_file=${path.join(root, "server.crt")} -c ssl_key_file=${path.join(root, "server.key")}`,
        "-l", path.join(root, "log"), "-w", "start"], { stdio: "ignore" });
    } catch {
      // Some pgserver wheels are built without SSL ("SSL is not supported by this build"); the stand-in cases above still run.
      context.skip("NOT_RUN: this pgserver build cannot serve TLS");
      return;
    }
    cleanups.push(() => { try { execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* already stopped */ } });
    const pgName = "pg";
    const pg = await import(pgName) as { Client: new (config: Record<string, unknown>) => { connect(): Promise<void>; query(text: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
    const roles = async () => { const c = new pg.Client({ host: "127.0.0.1", port, user: "admin", password: "live-admin-password", database: "postgres" }); await c.connect(); try { return JSON.stringify((await c.query("SELECT rolname, rolpassword FROM pg_authid ORDER BY rolname")).rows); } finally { await c.end(); } };
    const admin = file(root, "admin.uri", `postgresql://admin:live-admin-password@localhost:${port}/postgres?sslmode=verify-full&connect_timeout=5`);
    const otherCa = file(root, "other-ca.pem", other.caPem, 0o644), goodCa = file(root, "good-ca.pem", good.caPem, 0o644);
    const key = file(root, "key", KEY);
    const first = path.join(root, "first", "uri");
    await plane.provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: first, caPath: otherCa });
    expect(existsSync(first), "the CA that signed the server's certificate provisions").toBe(true);
    const before = await roles();
    const second = path.join(root, "second", "uri");
    await expect(plane.provisionDeploymentPostgres({ adminUriPath: admin, keyPath: key, deploymentId: DEPLOYMENT, uriOut: second, caPath: goodCa })).rejects.toMatchObject({ code: "database_unreachable" });
    expect(existsSync(second), "uriOut is absent").toBe(false);
    expect(await roles(), "pg_roles is unchanged").toBe(before);
  });
});

describe("the launch-channel tripwire against a real Postgres", () => {
  it.skipIf(pgserverBin === undefined)("NODE-TRIPWIRE-ROLE-UNCHANGED-LIVE: with execArgv or OPENSSL_CONF set, a child provision leaves the role, its password and the URI file as they were", { timeout: 240_000 }, async () => {
    const root = scratch();
    const data = path.join(root, "data"), pwfile = file(root, "pw", "live-admin-password");
    const port = await new Promise<number>(resolve => { const probe = net.createServer(); probe.listen(0, "127.0.0.1", () => { const found = (probe.address() as net.AddressInfo).port; probe.close(() => resolve(found)); }); });
    execFileSync(path.join(pgserverBin!, "initdb"), ["-D", data, "-U", "admin", `--pwfile=${pwfile}`, "--auth=scram-sha-256"], { stdio: "ignore" });
    execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", data, "-o", `-c listen_addresses=127.0.0.1 -p ${port} -c unix_socket_directories=${root}`, "-l", path.join(root, "log"), "-w", "start"], { stdio: "ignore" });
    cleanups.push(() => { try { execFileSync(path.join(pgserverBin!, "pg_ctl"), ["-D", data, "-m", "immediate", "stop"], { stdio: "ignore" }); } catch { /* already stopped */ } });
    const pgName = "pg";
    const pg = await import(pgName) as { Client: new (config: Record<string, unknown>) => { connect(): Promise<void>; query(text: string): Promise<{ rows: Record<string, unknown>[] }>; end(): Promise<void> } };
    const roles = async () => { const c = new pg.Client({ host: "127.0.0.1", port, user: "admin", password: "live-admin-password", database: "postgres" }); await c.connect(); try { return JSON.stringify((await c.query("SELECT rolname, rolpassword FROM pg_authid ORDER BY rolname")).rows); } finally { await c.end(); } };
    const input = { adminUriPath: file(root, "admin.uri", `postgresql://admin:live-admin-password@127.0.0.1:${port}/postgres`), keyPath: file(root, "key", KEY), deploymentId: DEPLOYMENT, uriOut: path.join(root, "out", "uri") };
    await plane.provisionDeploymentPostgres(input);
    const before = await roles(), kept = readFileSync(input.uriOut, "utf8");
    for (const one of launchChannels(root)) {
      const run = await inChild(root, input, one.env, 30_000, one.execArgv);
      expect(run.answer?.message, one.label).toBe(refusedMessage);
      expect(await roles(), `${one.label}: pg_authid is unchanged`).toBe(before);
      expect(readFileSync(input.uriOut, "utf8"), `${one.label}: the URI file is unchanged`).toBe(kept);
    }
  });
});
