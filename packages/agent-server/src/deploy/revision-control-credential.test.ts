// Cloud-only: fake Docker transport, real loopback authentication and a Node stdin probe (no Docker daemon).
import { fileURLToPath } from "node:url";
import { runInNewContext } from "node:vm";
import { Readable } from "node:stream";
import { isStudioToken } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import * as tokens from "../serve/token.js";
import * as revisions from "../serve/agent-server-revision.js";
import { withoutServerToken } from "../serve/agent-server.js";
import { prepareManagedRevisionServer } from "../serve/managed-revision-server.js";
import { spawnDocker, type DockerCallOptions, type DockerRunner } from "./docker-runner.js";
import { readBootstrapReceipt, revisionCompensateExec, revisionControlExec } from "./revision-control-client.js";

// Load and exercise BASE without depending on exports introduced by the fix.
const api = tokens as typeof tokens & {
  REVISION_CONTROL_DIGEST_ENV?: string;
  mintRevisionControlCredential?: () => string;
  revisionControlDigest?: (credential: string) => string;
};
const DIGEST_ENV = api.REVISION_CONTROL_DIGEST_ENV ?? "OMEGA_REVISION_CONTROL_DIGEST";
const mint = () => api.mintRevisionControlCredential?.() ?? `revision-control-${tokens.mintServeToken()}`;
const digest = (credential: string) => api.revisionControlDigest?.(credential) ?? tokens.serveTokenDigest(credential);
const ID = "c".repeat(64), PORT = 8791;
const RUNTIME = { deploymentId: "control-credential-fixture", revision: 1, runtimeId: "runtime", incarnation: "boot" };
const REQUEST = { operationId: "activate-one", runtime: RUNTIME, expectedAdmissionGeneration: 0 };
const PREPARED = { protocol: 1 as const, phase: "prepared" as const, runtime: RUNTIME };
const ACTIVE = { ...PREPARED, phase: "active" as const, operationId: REQUEST.operationId, committedAdmissionGeneration: 1 };
const cleanups: Array<() => void | Promise<unknown>> = [];
afterEach(async () => {
  try { for (const close of cleanups.splice(0).reverse()) await close(); }
  finally { vi.restoreAllMocks(); }
});
function managedOptions(env: NodeJS.ProcessEnv, token = tokens.mintServeToken()) {
  return { projectPath: fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url)),
    storePath: fileURLToPath(new URL("../../.omega/control-credential-unused.sqlite", import.meta.url)),
    token, env, port: 0, revisionMode: "candidate" as const, revisionControlPort: 0, revisionAdmissionGeneration: 0 };
}
function stubCandidate() {
  return vi.spyOn(revisions, "prepareAgentServerRevision").mockImplementation(options => ({
    ready: async () => ({ projectPath: options.projectPath, storePath: options.storePath, runtime: RUNTIME }),
    activate: async () => ACTIVE, compensate: async () => ACTIVE, close: async () => undefined
  }));
}

it("control exec delivers the credential and request on stdin as root, never in env or argv", async () => {
  const credential = mint();
  const candidate = { ...RUNTIME, revision: 2, runtimeId: "next", incarnation: "next-boot" };
  const calls: { args: readonly string[]; options: DockerCallOptions | undefined }[] = [];
  let reply: unknown = PREPARED;
  const docker: DockerRunner = async (args, options) => {
    calls.push({ args, options });
    return { code: 0, stdout: JSON.stringify({ status: 200, body: reply }), stderr: "" };
  };
  await revisionControlExec(docker, ID, PORT, credential, RUNTIME);
  reply = ACTIVE;
  await revisionControlExec(docker, ID, PORT, credential, RUNTIME, "activate", REQUEST);
  await revisionControlExec(docker, ID, PORT, credential, RUNTIME, "state", REQUEST);
  reply = { ...ACTIVE, operationId: `bootstrap-${RUNTIME.incarnation}` };
  await readBootstrapReceipt(docker, ID, PORT, credential, RUNTIME, 0);
  reply = ACTIVE;
  await revisionCompensateExec(docker, ID, PORT, credential, REQUEST, candidate);
  const cases = [
    { verb: "ready", request: undefined }, { verb: "activate", request: REQUEST },
    { verb: "state", request: REQUEST }, { verb: "state", request: undefined },
    { verb: "compensate", request: { ...REQUEST, candidate } }
  ];
  expect(calls).toHaveLength(cases.length);
  for (const [index, { verb, request }] of cases.entries()) {
    const { args, options } = calls[index]!;
    const input = JSON.stringify({ credential, request }) + "\n";
    expect(args).toEqual(["exec", "-i", "-u", "0", ID, "node", "-e", expect.any(String), verb, String(PORT)]);
    expect(args.join(" ")).not.toContain(credential);
    expect(args.join(" ")).not.toContain(REQUEST.operationId);
    expect(options).toEqual({ input, timeoutMs: 3_000 });
    expect(options).not.toHaveProperty("env");
    expect(options).not.toHaveProperty("onLine");
    const fetcher = vi.fn(async () => ({ status: 200, json: async () => PREPARED }));
    const write = vi.fn((_line: string, done: () => void) => done());
    await runInNewContext(args[7]!, { Buffer,
      process: { argv: ["node", verb, String(PORT)], stdin: Readable.from([Buffer.from(input)]), stdout: { write }, exit: vi.fn() },
      fetch: fetcher, AbortSignal: { timeout: () => new AbortController().signal } });
    expect(fetcher).toHaveBeenCalledExactlyOnceWith(`http://127.0.0.1:${PORT}/revision/${verb}`, {
      method: ["activate", "compensate"].includes(verb) ? "POST" : "GET", redirect: "error",
      headers: { authorization: `Bearer ${credential}`, "content-type": "application/json" }, signal: expect.anything(),
      ...(["activate", "compensate"].includes(verb) ? { body: JSON.stringify(request) } : {})
    });
    expect(write.mock.calls.map(([line]) => line)).toEqual([JSON.stringify({ status: 200, body: PREPARED }) + "\n"]);
  }
  // Malformed and over-cap input fail closed, including multibyte input below 64 Ki UTF-16 characters.
  for (const input of ["{", JSON.stringify({ request: REQUEST }),
    JSON.stringify({ credential, padding: "x".repeat(64 * 1024) }), JSON.stringify({ credential, padding: "é".repeat(33 * 1024) })]) {
    const fetcher = vi.fn(), write = vi.fn((_line: string, done: () => void) => done());
    await runInNewContext(calls[0]!.args[7]!, { Buffer,
      process: { argv: ["node", "ready", String(PORT)], stdin: Readable.from([Buffer.from(input)]), stdout: { write }, exit: vi.fn() },
      fetch: fetcher, AbortSignal: { timeout: () => new AbortController().signal } });
    expect(fetcher).not.toHaveBeenCalled();
    expect(write.mock.calls.map(([line]) => line)).toEqual(['{"status":0,"body":null}\n']);
  }
  // Exercise spawnDocker itself with a byte-count-only probe: no input is echoed, and EOF is required.
  const probe = 'let bytes = 0; process.stdin.on("data", chunk => { bytes += chunk.length; }); process.stdin.on("end", () => process.stdout.write(String(bytes)));';
  const input = JSON.stringify({ credential, request: REQUEST }) + "\n";
  const options = { input, timeoutMs: 3_000 };
  const result = await spawnDocker(process.execPath)(["-e", probe], options);
  expect(result).toEqual({ code: 0, stdout: String(Buffer.byteLength(input)), stderr: "" });
  await expect(spawnDocker(process.execPath)(["-e", probe], { timeoutMs: 3_000 })).resolves.toEqual({ code: 0, stdout: "0", stderr: "" });
});

it("the control listener accepts only the control credential, never the serve token", async () => {
  const prepare = stubCandidate(), serveToken = tokens.mintServeToken(), credential = mint();
  const env = { OMEGA_DEPLOY_NAME: RUNTIME.deploymentId, OMEGA_DEPLOY_REVISION: "1", [DIGEST_ENV]: digest(credential) };
  const managed = prepareManagedRevisionServer(managedOptions(env, serveToken));
  cleanups.push(() => managed.close());
  const ready = await managed.ready();
  for (const [presented, status] of [[serveToken, 401], [credential, 200], [mint(), 401]] as const) {
    const response = await fetch(`http://127.0.0.1:${ready.controlPort}/revision/ready`, {
      headers: { authorization: `Bearer ${presented}` }, signal: AbortSignal.timeout(3_000)
    });
    await response.arrayBuffer();
    expect(response.status).toBe(status);
  }
  expect(prepare.mock.calls[0]![0].env).not.toHaveProperty(DIGEST_ENV);
  expect(env[DIGEST_ENV]).toBe(digest(credential)); // Caller-owned environment is not mutated.
  expect(api.REVISION_CONTROL_DIGEST_ENV).toBe(DIGEST_ENV);
  expect(api.mintRevisionControlCredential).toBeTypeOf("function");
  expect(api.revisionControlDigest).toBeTypeOf("function");
  expect(credential).toMatch(/^revision-control-[A-Za-z0-9_-]{43}$/);
  expect(isStudioToken(credential)).toBe(false);
  expect(digest(credential)).toBe(tokens.serveTokenDigest(credential));
  expect(() => tokens.resolveServeToken({ env: { [tokens.SERVE_TOKEN_ENV]: credential } })).toThrow();
});

it("the project worker environment carries neither the serve token nor the control digest", () => {
  const env = { PATH: "/fixture/bin", OMEGA_DEPLOY_NAME: RUNTIME.deploymentId,
    [tokens.SERVE_TOKEN_ENV]: tokens.mintServeToken(), [DIGEST_ENV]: digest(mint()) };
  const scrubbed = withoutServerToken(env);
  expect(scrubbed).toEqual({ PATH: "/fixture/bin", OMEGA_DEPLOY_NAME: RUNTIME.deploymentId });
  expect(Object.hasOwn(scrubbed, tokens.SERVE_TOKEN_ENV)).toBe(false);
  expect(Object.hasOwn(scrubbed, DIGEST_ENV)).toBe(false);
  expect(env).toHaveProperty(tokens.SERVE_TOKEN_ENV);
  expect(env).toHaveProperty(DIGEST_ENV);
  const inheritedRead = vi.fn(() => { throw new Error("Inherited digest getter read"); });
  const inherited = Object.create(Object.defineProperty({}, DIGEST_ENV, { get: inheritedRead })) as NodeJS.ProcessEnv;
  expect(withoutServerToken(inherited)).toEqual({});
  expect(inheritedRead).not.toHaveBeenCalled();
});

it("managed mode refuses to start without a control credential digest", () => {
  const prepare = stubCandidate();
  const stamp = { OMEGA_DEPLOY_NAME: RUNTIME.deploymentId, OMEGA_DEPLOY_REVISION: "1" };
  const inheritedRead = vi.fn(() => { throw new Error("Inherited digest getter read"); });
  const inherited = Object.assign(Object.create(Object.defineProperty({}, DIGEST_ENV, { get: inheritedRead })), stamp) as NodeJS.ProcessEnv;
  for (const env of [stamp, { ...stamp, [DIGEST_ENV]: "" }, { ...stamp, [DIGEST_ENV]: mint() },
    { ...stamp, [DIGEST_ENV]: "sha256:bad" }, inherited]) {
    expect(() => {
      const managed = prepareManagedRevisionServer(managedOptions(env));
      cleanups.push(() => managed.close());
    }).toThrow(/control.*digest/i);
  }
  expect(prepare).not.toHaveBeenCalled();
  expect(inheritedRead).not.toHaveBeenCalled();
});
