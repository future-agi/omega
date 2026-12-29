// gwcv2 S6: the verified user of a live `omega serve` request reaches a LangGraph bridge run as serverAuthUser, and only
// from the front. Real front server, Studio, worker and an omega-bridge/1 child (the bridge package's fake-bridge.mjs,
// recording each run body it receives); a deterministic simulation, NOT a Python/LangGraph run.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { canonicalJson } from "@omega/core";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeServeAuthUser } from "@omega/studio";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { startAgentServer, type AgentServerOptions } from "./agent-server.js";
import { resetServeAuthUserRefusalLog, serveAuthUserOf, serveAuthUsers } from "./auth-user.js";
import { serveCronFire } from "./crons.js";
import * as proxy from "./proxy.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const FAKE_BRIDGE = fileURLToPath(new URL("../../../studio-adapter-bridge/test/fake-bridge.mjs", import.meta.url));
const TOKEN = "synthetic-auth-user-deployment-token-000000000";
// Distinctive values: none of them may appear in any stored byte or log line.
const ALICE_NAME = "Alice Synthetic-Display-7Q";
const ALICE_EMAIL = "alice.synthetic-7q@example.test";
const BOB_EMAIL = "bob.synthetic-7q@example.test";
const ALICE_PERMISSION = "synthetic-perm-7q:write";
const ALICE = { identity: "alice", permissions: ["threads:read", ALICE_PERMISSION], display: { name: ALICE_NAME } };
const ALICE_WITH_EMAIL = { ...ALICE, display: { name: ALICE_NAME, email: ALICE_EMAIL } };
const BOB = { identity: "bob", permissions: ["threads:read"], display: { name: "Bob Synthetic", email: BOB_EMAIL } };
const SPOOF = Buffer.from(JSON.stringify({ identity: "mallory", permissions: ["admin"] })).toString("base64url");

const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { vi.restoreAllMocks(); resetServeAuthUserRefusalLog(); for (const close of cleanups.splice(0).reverse()) await close(); });

type Body = Record<string, unknown>;

async function fixture(options: Partial<AgentServerOptions> = {}, customAuth = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "auth-user-seam-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  // The fake child records every run body (one JSON line each), so the test sees exactly what the bridge received.
  const source = readFileSync(FAKE_BRIDGE, "utf8").replace('record("runs.json", {', 'record("bodies.json", run); record("runs.json", {');
  expect(source).toContain('record("bodies.json", run)');
  await writeFile(path.join(dir, "agent.mjs"), source);
  const entries = [{ id: "graph", label: "Graph", framework: "langgraph", state: "native", streams: ["message"], interrupts: true }];
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [], bridge: { command: [process.execPath, "agent.mjs", "--entries", JSON.stringify(entries)] },
    ...(customAuth ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  // A bearer credential names one synthetic principal; its attributes are what an authenticate hook returns.
  await writeFile(path.join(dir, "auth.mjs"), `
    const users = {
      "alice-cred": { kind: "user", id: "alice", attributes: { permissions: ${JSON.stringify(ALICE.permissions)}, name: ${JSON.stringify(ALICE_NAME)},
        email: ${JSON.stringify(ALICE_EMAIL)}, private: "never-forwarded-attribute" } },
      "bob-cred": { kind: "user", id: "bob", attributes: { permissions: ["threads:read"], name: "Bob Synthetic", email: ${JSON.stringify(BOB_EMAIL)} } },
      "plain-cred": { kind: "user", id: "plain" },
      "eve-cred": { kind: "user", id: "dispatch:eve", attributes: { permissions: ["admin"] } },
      "wide-cred": { kind: "user", id: "wide", attributes: { permissions: Array.from({ length: 65 }, (_, i) => "p" + i) } },
      "long-cred": { kind: "user", id: "${"l".repeat(257)}" }
    };
    export const auth = {
      authenticate: ({ headers }) => users[String(headers.authorization ?? "").replace(/^Bearer /, "")] ?? null,
      auth: { "*": () => ({ allow: true }) }
    };
  `);
  const storePath = path.join(dir, "runs.sqlite");
  const env = { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" };
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env, ...options });
  cleanups.push(() => server.close());
  const bodiesFile = path.join(dir, ".omega", "bridge", "process", "bodies.json");
  const bodies = async (): Promise<Body[]> => existsSync(bodiesFile)
    ? (await readFile(bodiesFile, "utf8")).trim().split("\n").filter(Boolean).map(line => JSON.parse(line) as Body) : [];
  const as = (credential: string, extra: Record<string, string> = {}) => new StudioClient({ baseUrl: server.url, token: credential,
    fetch: (input, init) => {
      const headers = new Headers(init?.headers);
      for (const [name, value] of Object.entries(extra)) headers.set(name, value);
      return fetch(input, { ...init, headers });
    } });
  return { dir, server, storePath, bodies, as };
}

const lastUser = async (bodies: () => Promise<Body[]>) => {
  const all = await bodies();
  const last = all.at(-1)!;
  return Object.hasOwn(last, "serverAuthUser") ? last.serverAuthUser : "absent";
};

type WalkFs = { readdir: typeof readdir; readFile: typeof readFile };
const realFs: WalkFs = { readdir, readFile };

/** Every byte the deployment stored under its project and store: no value of the user may be there. */
async function walkStored(dir: string, fs: WalkFs = realFs): Promise<{ text: string; vanished: string[]; files: string[] }> {
  const parts: string[] = [];
  const files: string[] = [];
  const vanished: string[] = [];
  const walk = async (at: string): Promise<void> => {
    // Only an entry that was listed and then vanished (ENOENT on its readdir/readFile) is tolerated, and counted; anything else throws.
    const listed = await fs.readdir(at, { withFileTypes: true }).catch((error: unknown) => {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT" || at === dir) throw error;
      vanished.push(at); return [];
    });
    for (const item of listed) {
      const file = path.join(at, item.name);
      // The fixture's own sources, and the fake child's record of what it received, are not the deployment's storage.
      if (file === path.join(dir, ".omega", "bridge", "process") || ["agent.mjs", "auth.mjs", "omega.studio.json"].includes(path.relative(dir, file))) continue;
      if (item.isDirectory()) await walk(file);
      else {
        const bytes = await fs.readFile(file).catch((error: unknown) => {
          if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
          vanished.push(file); return undefined;
        });
        if (bytes !== undefined) { parts.push(bytes.toString("latin1")); files.push(file); }
      }
    }
  };
  await walk(dir);
  return { text: parts.join("\n"), vanished, files };
}

async function storedText(dir: string): Promise<string> { return (await walkStored(dir)).text; }

/** Every path under `dir`, directories included. */
async function allPaths(dir: string): Promise<string[]> {
  return (await readdir(dir, { recursive: true })).map(entry => path.join(dir, entry));
}

describe("S6: the front's verified user reaches a LangGraph bridge run, and nothing else does", () => {
  it("a custom-auth principal's run carries exactly identity, permissions, display.name and its own email by default; the option or env turns the email off", async () => {
    const { as, bodies } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    expect((await alice.runOnThread(thread.id, { input: "hello" })).status).toBe("succeeded");
    expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
    // A user whose hook returned no attributes still has an identity, with no permissions and no display.
    const plain = as("plain-cred");
    const other = await plain.createThread({ entryId: "graph" });
    expect((await plain.runOnThread(other.id, { input: "hello" })).status).toBe("succeeded");
    expect(await lastUser(bodies)).toEqual({ identity: "plain", permissions: [] });

    for (const off of [{ authUser: { includeEmail: false } }, { env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "", OMEGA_SERVE_AUTH_USER_EMAIL: "off" } }]) {
      const quiet = await fixture(off);
      const client = quiet.as("alice-cred");
      const quietThread = await client.createThread({ entryId: "graph" });
      expect((await client.runOnThread(quietThread.id, { input: "hello" })).status).toBe("succeeded");
      expect(await lastUser(quiet.bodies)).toEqual(ALICE);
    }
  });

  it("only the requesting principal's own email reaches a run: never another member's", async () => {
    const { as, bodies } = await fixture();
    const alice = as("alice-cred"), bob = as("bob-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    expect((await alice.runOnThread(thread.id, { input: "hello" })).status).toBe("succeeded");
    expect(JSON.stringify((await bodies()).at(-1))).not.toContain(BOB_EMAIL);
    expect((await bob.runOnThread((await bob.createThread({ entryId: "graph" })).id, { input: "hello" })).status).toBe("succeeded");
    expect(JSON.stringify((await bodies()).at(-1))).toContain(BOB_EMAIL);
    expect(JSON.stringify((await bodies()).at(-1))).not.toContain(ALICE_EMAIL);
  });

  it("run views, events and checkpoints that a share link or export is built from carry no email", async () => {
    const { as, server } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    const run = await alice.runOnThread(thread.id, { input: "hello" });
    expect(run.status).toBe("succeeded");
    const texts: string[] = [JSON.stringify(run), JSON.stringify(await alice.getRun(run.id))];
    for (const route of [`/runs/${run.id}/events`, `/runs/${run.id}/checkpoints`, `/threads/${thread.id}`, `/threads/${thread.id}/runs`]) {
      const answer = await fetch(`${server.url}/studio/v1${route}`, { headers: { authorization: "Bearer alice-cred" } });
      texts.push(await answer.text());
    }
    for (const text of texts) { expect(text).not.toContain(ALICE_EMAIL); expect(text).not.toContain("serverAuthUser"); }
  });

  for (const mode of ["direct callback", "run events address"] as const) {
    it(`webhook deliveries of two members' runs carry neither member's email (${mode})`, async () => {
      const webhook = "https://hooks.example.com/omega/run-done";
      const received: Array<{ headers: string; body: string; run: { id: string; status: string; webhook: string } }> = [];
      const receiver: Server = createServer((req, res) => {
        const chunks: Buffer[] = [];
        req.on("data", (chunk: Buffer) => chunks.push(chunk));
        req.on("end", () => {
          const body = Buffer.concat(chunks).toString("utf8");
          received.push({ headers: JSON.stringify(req.rawHeaders), body, run: (JSON.parse(body) as { run: { id: string; status: string; webhook: string } }).run });
          res.writeHead(202, { "content-type": "application/json" }).end("{}");
        });
      });
      await new Promise<void>(resolve => receiver.listen(0, "127.0.0.1", resolve));
      cleanups.push(() => new Promise<void>(resolve => { receiver.closeAllConnections(); receiver.close(() => resolve()); }));
      const address = `http://127.0.0.1:${(receiver.address() as AddressInfo).port}/received`;
      // Direct callbacks go to https only: the test sends that one address to the loopback receiver instead.
      const nativeFetch = globalThis.fetch;
      vi.stubGlobal("fetch", (input: Parameters<typeof fetch>[0], init?: RequestInit) => nativeFetch(String(input) === webhook ? address : input, init));
      cleanups.push(() => { vi.unstubAllGlobals(); });
      const secrets = await mkdtemp(path.join(SCRATCH, "auth-user-webhook-"));
      cleanups.push(() => rm(secrets, { recursive: true, force: true }));
      const secretFile = path.join(secrets, "signing-once");
      await writeFile(secretFile, "synthetic-signing-value", { mode: 0o400 });
      const { as, bodies } = await fixture({ env: { ...process.env, OMEGA_DEPLOY_NAME: "", OMEGA_DEPLOY_REVISION: "3", ...(mode === "direct callback"
        ? { OMEGA_RUN_CALLBACK_ORIGINS: new URL(webhook).origin, OMEGA_RUN_CALLBACK_SECRET_FILE: secretFile }
        : { OMEGA_RUN_EVENTS_URL: address, OMEGA_RUN_EVENTS_KEY_ID: "synthetic-key-id", OMEGA_RUN_EVENTS_SECRET_FILE: secretFile }) } });
      const alice = as("alice-cred"), bob = as("bob-cred");
      const start = async (client: StudioClient, input: string) => client.runOnThread((await client.createThread({ entryId: "graph" })).id, { input, webhook });

      // Each member's run did get that member's email in the graph, so its delivery is one that could have leaked it.
      const first = await start(alice, "hello");
      expect(first.status).toBe("succeeded");
      expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
      const second = await start(bob, "hello");
      expect(second.status).toBe("succeeded");
      expect(await lastUser(bodies)).toEqual(BOB);
      // A run one member starts and the other resumes: in direct mode its wait is delivered too, with the checkpoint's state.
      const waiting = await start(alice, "please interrupt");
      expect(waiting.status).toBe("waiting");
      const [row] = (await listInterrupts(bob, { runId: waiting.id })).interrupts;
      expect((await resolveInterrupt(bob, row!.id, { decision: "answer", answer: "yes" })).run.status).toBe("succeeded");
      expect(await lastUser(bodies)).toEqual(BOB);

      const expected = [[first.id, "succeeded"], [second.id, "succeeded"], ...(mode === "direct callback" ? [[waiting.id, "waiting"]] : []), [waiting.id, "succeeded"]]
        .map(pair => pair.join(" ")).sort();
      const delivered = () => [...new Set(received.map(({ run }) => `${run.id} ${run.status}`))].sort();
      await vi.waitFor(() => { expect(delivered()).toEqual(expected); }, { timeout: 20_000, interval: 50 });
      expect(received.every(({ run }) => run.webhook === webhook)).toBe(true);
      const encoded = [ALICE_WITH_EMAIL, BOB].map(user => (encodeServeAuthUser(user as never) as { value: string }).value);
      for (const { headers, body } of received) {
        for (const needle of [ALICE_EMAIL, BOB_EMAIL, ALICE_NAME, "Bob Synthetic", "serverAuthUser", "x-omega-auth-user", ...encoded]) {
          expect(`${headers}\n${body}`.toLowerCase().includes(needle.toLowerCase()), needle).toBe(false);
        }
      }
    }, 60_000);
  }

  it("a client-sent x-omega-auth-user never reaches Studio, in any spelling, repeated or comma-joined", async () => {
    const { as, bodies, server } = await fixture();
    const forward = vi.spyOn(proxy, "forwardRequest");
    for (const extra of [{ "x-omega-auth-user": SPOOF }, { "X-Omega-Auth-User": SPOOF }, { "x-omega-auth-user": `${SPOOF}, ${SPOOF}` }]) {
      const alice = as("alice-cred", extra);
      const thread = await alice.createThread({ entryId: "graph" });
      expect((await alice.runOnThread(thread.id, { input: "hello" })).status).toBe("succeeded");
      expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
    }
    // A repeated header (two raw lines) on the wire, sent with node:http so both lines really go out.
    const before = (await bodies()).length;
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    const url = new URL(`/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, server.url);
    let debugText = "";
    const status = await new Promise<number>((resolve, reject) => {
      const req = httpRequest(url, { method: "POST", headers: ["host", url.host, "authorization", "Bearer alice-cred", "content-type", "application/json",
        "x-omega-auth-user", SPOOF, "X-OMEGA-AUTH-USER", SPOOF] as unknown as IncomingHttpHeaders }, res => { res.on("data", c => { debugText += String(c); }); res.on("end", () => resolve(res.statusCode ?? 0)); });
      req.on("error", reject);
      req.end(JSON.stringify({ input: "hello" }));
    });
    expect(status, debugText).toBe(200);
    expect((await bodies()).length).toBe(before + 1);
    expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
    expect(forward).toHaveBeenCalled();
  });

  it("the deployment token (operator) gives no user; a request on Studio's private listener without its token is refused", async () => {
    const { as, bodies, server } = await fixture({}, false);
    const operator = as(TOKEN, { "x-omega-auth-user": SPOOF });
    const thread = await operator.createThread({ entryId: "graph" });
    expect((await operator.runOnThread(thread.id, { input: "hello" })).status).toBe("succeeded");
    expect(await lastUser(bodies)).toBe("absent");
    const before = (await bodies()).length;
    const direct = await fetch(`http://127.0.0.1:${server.studioPort}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, {
      method: "POST", headers: { "content-type": "application/json", "x-omega-auth-user": encodeServeAuthUser(ALICE as never).value as string },
      body: JSON.stringify({ input: "hello" }) } as RequestInit);
    expect(direct.status).toBe(401);
    expect((await bodies()).length).toBe(before);
  });

  it("an over-bound principal gives no user (never a truncated one) and logs a reason code without the value", async () => {
    const { as, bodies } = await fixture();
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      written.push(String(chunk)); return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
    for (const [credential, code] of [["wide-cred", "permissions_invalid"], ["long-cred", "identity_invalid"]] as const) {
      const client = as(credential);
      const thread = await client.createThread({ entryId: "graph" });
      expect((await client.runOnThread(thread.id, { input: "hello" })).status).toBe("succeeded");
      expect(await lastUser(bodies)).toBe("absent");
      expect(written.join("")).toContain(`(${code})`);
    }
    expect(written.join("")).not.toContain("l".repeat(257));
    expect(written.join("")).not.toContain("p64");
  });

  it("a resume and a rerun by a second principal carry the second principal, not the starter", async () => {
    const { as, bodies } = await fixture();
    const alice = as("alice-cred"), bob = as("bob-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    const waiting = await alice.runOnThread(thread.id, { input: "please interrupt" });
    expect(waiting.status).toBe("waiting");
    expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
    const [row] = (await listInterrupts(bob, { runId: waiting.id })).interrupts;
    const resolved = await resolveInterrupt(bob, row!.id, { decision: "answer", answer: "yes" });
    expect(resolved.run.status).toBe("succeeded");
    const resumed = (await bodies()).at(-1)!;
    expect(resumed.resume).toBe("yes");
    expect(resumed.serverAuthUser).toEqual(BOB);
    const first = await alice.run({ entry: "graph", input: "hello" });
    expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
    expect((await bob.rerun(first.id)).status).toBe("succeeded");
    expect(await lastUser(bodies)).toEqual(BOB);
  });

  it("a caller langgraph_auth_user in input or configurable is stripped and never reaches the bridge", async () => {
    const { as, bodies } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    const run = await alice.runOnThread(thread.id, { input: { message: "hello", langgraph_auth_user: { identity: "mallory" }, langgraph_auth_user_id: "mallory" },
      metadata: { configurable: { model: "small", langgraph_auth_user: { identity: "mallory" }, langgraph_auth_permissions: ["admin"] } } });
    expect(run.status).toBe("succeeded");
    const body = (await bodies()).at(-1)!;
    expect(body.input).toEqual({ message: "hello" });
    expect(body.configurable).toEqual({ model: "small" });
    expect(body.serverAuthUser).toEqual(ALICE_WITH_EMAIL);
  });

  it("stores neither the value nor any sign of it: run records, receipts and the stored idempotency answer", async () => {
    const { as, bodies, dir, storePath, server } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    expect((await alice.runOnThread(thread.id, { input: "hello" }, { idempotencyKey: "auth-user-key-1" })).status).toBe("succeeded");
    expect((await alice.runOnThread(thread.id, { input: "hello" }, { idempotencyKey: "auth-user-key-1" })).status).toBe("succeeded");
    const waiting = await alice.runOnThread((await alice.createThread({ entryId: "graph" })).id, { input: "please interrupt" });
    const [row] = (await listInterrupts(alice, { runId: waiting.id })).interrupts;
    await resolveInterrupt(alice, row!.id, { decision: "answer", answer: "yes" }, "auth-user-key-2");
    expect((await bodies()).filter(body => Object.hasOwn(body, "serverAuthUser")).length).toBeGreaterThanOrEqual(3);
    const encoded = (encodeServeAuthUser(ALICE as never) as { value: string }).value;
    expect(existsSync(storePath)).toBe(true);
    // Quiescence first: the front, Studio, the worker and the store are closed (agent-server.ts `close`, which awaits the front,
    // the inner Studio and the worker in order) before any byte is read, so no trace lock or its removal is still in flight.
    await server.close();
    const walked = await walkStored(dir);
    // S6-NO-LOCK-FILES-AFTER-CLOSE: a closed deployment leaves no `*.lock.*` (nor `*.lock`) entry behind.
    expect((await allPaths(dir)).filter(entry => /\.lock(\.|$)/.test(path.basename(entry)))).toEqual([]);
    expect(walked.vanished).toEqual([]);
    const text = walked.text;
    for (const needle of [ALICE_NAME, ALICE_EMAIL, ALICE_PERMISSION, encoded, "serverAuthUser", "x-omega-auth-user"]) {
      expect(text.includes(needle), needle).toBe(false);
    }
  });

  it("S6-STORED-TEXT-AFTER-QUIESCENCE: an entry that is listed and then vanishes is counted, never a failure, and an existing file is never skipped", async () => {
    const dir = await mkdtemp(path.join(SCRATCH, "walk-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await mkdir(path.join(dir, "sub", "gone-dir"), { recursive: true });
    await writeFile(path.join(dir, "kept.txt"), "kept-bytes");
    await writeFile(path.join(dir, "sub", "kept-too.txt"), "kept-too-bytes");
    await writeFile(path.join(dir, "sub", "gone.lock.x"), "transient");
    const fs: WalkFs = {
      readdir: (async (at: string, ...rest: unknown[]) => {
        const listed = await (readdir as (...args: unknown[]) => Promise<unknown>)(at, ...rest);
        // Removed after the listing, before the walk reads it.
        if (at === path.join(dir, "sub")) { await rm(path.join(dir, "sub", "gone.lock.x"), { force: true }); await rm(path.join(dir, "sub", "gone-dir"), { recursive: true, force: true }); }
        return listed;
      }) as WalkFs["readdir"],
      readFile: readFile
    };
    const walked = await walkStored(dir, fs);
    expect(walked.vanished.map(file => path.basename(file)).sort()).toEqual(["gone-dir", "gone.lock.x"]);
    expect(walked.text).toContain("kept-bytes");
    expect(walked.text).toContain("kept-too-bytes");
    expect(walked.text).not.toContain("transient");
    // Any other failure is still a failure.
    await expect(walkStored(dir, { readdir, readFile: (async () => { throw Object.assign(new Error("denied"), { code: "EACCES" }); }) as unknown as WalkFs["readFile"] })).rejects.toThrow("denied");
  });

  it("a custom auth hook cannot produce a dispatch: identity: authentication refuses it, and the user builder gives a fixed reason code", async () => {
    const { as, bodies } = await fixture();
    const eve = as("eve-cred");
    await expect(eve.createThread({ entryId: "graph" })).rejects.toThrow();
    expect((await bodies()).length).toBe(0);
    expect(serveAuthUserOf({ kind: "user", id: "dispatch:x" }, true)).toBe("identity_reserved");
    expect(serveAuthUserOf({ kind: "user", id: "dispatch:x", attributes: { permissions: ["admin"] } }, false)).toBe("identity_reserved");
  });

  it("the over-bound line is written once per reason code per minute, without an identity", async () => {
    const { as } = await fixture();
    const written: string[] = [];
    const write = process.stderr.write.bind(process.stderr);
    vi.spyOn(process.stderr, "write").mockImplementation(((chunk: string | Uint8Array, ...rest: unknown[]) => {
      written.push(String(chunk)); return (write as (...args: unknown[]) => boolean)(chunk, ...rest);
    }) as typeof process.stderr.write);
    const wide = as("wide-cred");
    for (let i = 0; i < 3; i += 1) {
      const thread = await wide.createThread({ entryId: "graph" });
      expect((await wide.runOnThread(thread.id, { input: "hello" })).status).toBe("succeeded");
    }
    const lines = written.join("").split("\n").filter(line => line.includes("(permissions_invalid)"));
    expect(lines).toHaveLength(1);
    expect(lines[0]).not.toContain("wide");
  });

  it("a real minted dispatch credential gives the request dispatch:<sub> with no permissions, as the front hands it to Studio", async () => {
    // Not a bridge run: a deployed bridge keeps its state under /data, which a test machine does not have. This is the front's
    // half end to end (a real credential verified by the real front); the bridge half is the S6 tests above.
    const keys = generateKeyPairSync("ed25519");
    const { server } = await fixture({
      managedRuntime: { expectedAdmissionGeneration: 0 },
      env: { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "dep", OMEGA_DEPLOY_REVISION: "7", OMEGA_DEPLOY_TENANT: "tenant",
        OMEGA_DISPATCH_PUBLIC_KEYS: keys.publicKey.export({ format: "jwk" }).x! }
    }, false);
    const handed: Array<string | undefined> = [];
    const original = proxy.forwardRequest;
    vi.spyOn(proxy, "forwardRequest").mockImplementation((req, res, options) => { handed.push(serveAuthUsers.get(req)); return original(req, res, options); });
    const body = JSON.stringify({ entry: "graph", input: "hello" });
    const now = Math.floor(Date.now() / 1000);
    const payload = Buffer.from(JSON.stringify({ v: 1, ten: "tenant", aud: "dep", rev: 7, op: "createRun", entry: "graph", thread: null, sub: "alice-sub",
      iat: now, exp: now + 30, jti: randomBytes(16).toString("base64url"),
      bh: createHash("sha256").update(canonicalJson(JSON.parse(body))).digest("base64url") }));
    const bearer = `omega-dispatch.v1.${payload.toString("base64url")}.${sign(null, payload, keys.privateKey).toString("base64url")}`;
    await fetch(`${server.url}/studio/v1/runs`, { method: "POST", headers: { authorization: `Bearer ${bearer}`, "content-type": "application/json" }, body });
    expect(handed).toEqual([(encodeServeAuthUser({ identity: "dispatch:alice-sub", permissions: [] }) as { value: string }).value]);
  });

  it("a cron firing's run start carries no user: only Studio's token and the fixed cron actor", async () => {
    const seen: IncomingHttpHeaders[] = [];
    const upstream: Server = createServer((req, res) => {
      seen.push(req.headers);
      res.writeHead(202, { "content-type": "application/json" }).end(JSON.stringify({ id: `run-${seen.length}` }));
    });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
    const fire = serveCronFire({ host: "127.0.0.1", port: (upstream.address() as AddressInfo).port, token: "studio-token" });
    const at = "2026-11-12T10:01:00.000Z";
    for (const newThread of [false, true]) {
      const cron = { id: "cron_1", schedule: "* * * * *", timezone: "UTC", entryId: "graph", threadId: null, paused: false, nextRunAt: at,
        lastRunAt: null, lastRunId: null, lastSkippedAt: null, createdAt: at, updatedAt: at, createdBy: "user:alice",
        request: { entry: "graph", input: "from cron", ...(newThread ? { newThread: true } : {}) } };
      expect(await fire({ cron: cron as never, scheduledAt: at, idempotencyKey: `omega-cron.cron_1.${at}.${String(newThread)}` })).toHaveProperty("runId");
    }
    expect(seen).toHaveLength(3);
    for (const headers of seen) {
      expect(headers["x-omega-auth-user"]).toBeUndefined();
      expect(headers["x-omega-actor"]).toBe("cron");
    }
  });
});

describe("the user a principal gives (front side)", () => {
  it("a dispatch principal gives dispatch:<sub> with no permissions; the token and a channel give none", () => {
    expect(serveAuthUserOf({ kind: "dispatch", id: "dispatch:worker-7" }, true)).toEqual({ identity: "dispatch:worker-7", permissions: [] });
    expect(serveAuthUserOf({ kind: "token" }, true)).toBeUndefined();
    expect(serveAuthUserOf({ kind: "channel", id: "slack:T1" }, true)).toBeUndefined();
    expect(serveAuthUserOf({ kind: "service" }, true)).toBeUndefined();
    expect(serveAuthUserOf(undefined, true)).toBeUndefined();
    expect(serveAuthUserOf({ kind: "user", id: "u", attributes: { permissions: "admin" } }, false)).toBe("permissions_invalid");
    expect(serveAuthUserOf({ kind: "user", id: "u", attributes: { name: 7 } }, false)).toBe("display_invalid");
    expect(serveAuthUserOf({ kind: "user", id: "u", attributes: { email: "u@example.test" } }, false)).toEqual({ identity: "u", permissions: [] });
  });

  it("the proxy strips every client copy of the header and sends only the front's own, beside Studio's token", async () => {
    const seen: IncomingHttpHeaders[] = [];
    const upstream: Server = createServer((req, res) => { seen.push(req.headers); res.end("{}"); });
    await new Promise<void>(resolve => upstream.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => upstream.close(resolve)));
    const front: Server = createServer((req, res) => {
      if (req.url === "/mine") serveAuthUsers.set(req, "front-value");
      void proxy.forwardRequest(req, res, { upstream: { host: "127.0.0.1", port: (upstream.address() as AddressInfo).port },
        authorization: req.url === "/open" ? null : "Bearer studio", onUnavailable: () => undefined });
    });
    await new Promise<void>(resolve => front.listen(0, "127.0.0.1", resolve));
    cleanups.push(() => new Promise(resolve => front.close(resolve)));
    const port = (front.address() as AddressInfo).port;
    for (const route of ["/none", "/mine", "/open"]) {
      await fetch(`http://127.0.0.1:${port}${route}`, { headers: { "X-Omega-Auth-User": SPOOF } });
    }
    expect(seen.map(headers => headers["x-omega-auth-user"])).toEqual([undefined, "front-value", undefined]);
  });
});
