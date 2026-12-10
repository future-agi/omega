// A thread run that carries a LangGraph command (`POST /threads/{id}/runs` with `{ command }`) resumes the thread's waiting
// bridge run as resumeRun does, so the child receives the signed-in user of that request as serverAuthUser, and a caller the
// policy refuses on resumeRun is refused the same way. Real front server, Studio, worker and an omega-bridge/1 child (the
// bridge package's fake-bridge.mjs, recording each run body it receives); a deterministic simulation, NOT a Python/LangGraph run.
import { createHash, generateKeyPairSync, randomBytes, sign } from "node:crypto";
import { canonicalJson } from "@omega/core";
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { existsSync, readFileSync } from "node:fs";
import { createServer, request as httpRequest, type IncomingHttpHeaders, type Server } from "node:http";
import type { AddressInfo } from "node:net";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { encodeServeAuthUser, StudioWorkerHost } from "@omega/studio";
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
        email: ${JSON.stringify(ALICE_EMAIL)}, private: "unforwarded-attribute" } },
      "bob-cred": { kind: "user", id: "bob", attributes: { permissions: ["threads:read"], name: "Bob Synthetic", email: ${JSON.stringify(BOB_EMAIL)} } },
      "plain-cred": { kind: "user", id: "plain" },
      "carol-cred": { kind: "user", id: "carol", attributes: { permissions: ["threads:read"] } },
      "eve-cred": { kind: "user", id: "dispatch:eve", attributes: { permissions: ["admin"] } },
      "wide-cred": { kind: "user", id: "wide", attributes: { permissions: Array.from({ length: 65 }, (_, i) => "p" + i) } },
      "long-cred": { kind: "user", id: "${"l".repeat(257)}" }
    };
    export const auth = {
      authenticate: ({ headers }) => users[String(headers.authorization ?? "").replace(/^Bearer /, "")] ?? null,
      auth: {
        "runs:update": ({ principal }) => principal.id === "carol" ? { allow: false, status: 404, reason: "policy-secret-reason" } : { allow: true },
        "*": () => ({ allow: true })
      }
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

const post = (url: string, credential: string, body: unknown) => fetch(url, {
  method: "POST", headers: { "content-type": "application/json", authorization: `Bearer ${credential}` }, body: JSON.stringify(body)
});

describe("a thread run command on a bridge thread carries the signed-in user of the request", () => {
  it("a resume command reaches the child with the second principal, not the one who started the run", async () => {
    const { as, bodies, server } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    expect((await alice.runOnThread(thread.id, { input: "please interrupt" })).status).toBe("waiting");
    expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
    const answer = await post(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, "bob-cred", { command: { resume: "yes" } });
    expect(answer.status, await answer.clone().text()).toBe(200);
    const resumed = (await bodies()).at(-1)!;
    expect(resumed.resume).toBeDefined();
    expect(resumed.serverAuthUser).toEqual(BOB);
  });

  it("a goto command reaches the child with the owner of the request", async () => {
    const { as, bodies, server } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    expect((await alice.runOnThread(thread.id, { input: "please interrupt" })).status).toBe("waiting");
    const before = (await bodies()).length;
    const answer = await post(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, "alice-cred", { command: { goto: "graph" } });
    expect(answer.status, await answer.clone().text()).toBe(200);
    expect((await bodies()).length).toBe(before + 1);
    expect(await lastUser(bodies)).toEqual(ALICE_WITH_EMAIL);
  });

  it("the same request through the stream route carries the user too", async () => {
    const { as, bodies, server } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    expect((await alice.runOnThread(thread.id, { input: "please interrupt" })).status).toBe("waiting");
    const answer = await post(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs/stream`, "bob-cred", { command: { resume: "yes" } });
    expect(answer.status, await answer.clone().text()).toBe(200);
    await answer.text();
    expect(await lastUser(bodies)).toEqual(BOB);
  });
});

describe("a caller the policy refuses on resumeRun", () => {
  it("is refused a command exactly as the resume route refuses them, and the child is not reached", async () => {
    const { as, bodies, server } = await fixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "graph" });
    const waiting = await alice.runOnThread(thread.id, { input: "please interrupt" });
    expect(waiting.status).toBe("waiting");
    const before = (await bodies()).length;
    const viaResume = await post(`${server.url}/studio/v1/runs/${encodeURIComponent(waiting.id)}/resume`, "carol-cred", { checkpointId: "x" });
    const viaCommand = await post(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, "carol-cred", { command: { resume: "yes" } });
    const viaGoto = await post(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, "carol-cred", { command: { goto: "graph" } });
    expect(viaResume.status).toBe(404);
    expect(viaCommand.status).toBe(viaResume.status);
    expect(viaGoto.status).toBe(viaResume.status);
    const refusal = await viaResume.text();
    expect(await viaCommand.text()).toBe(refusal);
    expect(await viaGoto.text()).toBe(refusal);
    expect((await bodies()).length).toBe(before);
  });
});

// A native workflow has no bridge child to record a body: the user is what the worker's attempt is handed. Real front server,
// Studio, worker and SQLite; the attempts of the real worker host are spied, their options read, and nothing is replaced.
describe("a thread run command on a native thread carries the signed-in user of the request", () => {
  async function nativeFixture() {
    await mkdir(SCRATCH, { recursive: true });
    const dir = await mkdtemp(path.join(SCRATCH, "run-command-user-native-"));
    cleanups.push(() => rm(dir, { recursive: true, force: true }));
    await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
      entries: [{ id: "ask", kind: "workflow", module: "./ask.mjs", export: "workflow" }], auth: { path: "./auth.mjs:auth" }
    }));
    await writeFile(path.join(dir, "ask.mjs"), `
      import { createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep, waitStep, workflowEdge } from "@omega/core";
      export const workflow = defineWorkflow({
        id: "ask", name: "Ask",
        steps: [inputStep("input"), waitStep("ask", { resumeKey: "ask", config: { answerSchema: { type: "string" } } }), outputStep("final")],
        edges: [workflowEdge("input", "ask"), workflowEdge("ask", "final")]
      });
      export const app = createOmega({ providers: [], trace: new InMemoryTraceSink() });
    `);
    await writeFile(path.join(dir, "auth.mjs"), `
      const users = {
        "alice-cred": { kind: "user", id: "alice", attributes: { permissions: ${JSON.stringify(ALICE.permissions)}, name: ${JSON.stringify(ALICE_NAME)}, email: ${JSON.stringify(ALICE_EMAIL)} } },
        "bob-cred": { kind: "user", id: "bob", attributes: { permissions: ["threads:read"], name: "Bob Synthetic", email: ${JSON.stringify(BOB_EMAIL)} } }
      };
      export const auth = {
        authenticate: ({ headers }) => users[String(headers.authorization ?? "").replace(/^Bearer /, "")] ?? null,
        auth: { "*": () => ({ allow: true }) }
      };
    `);
    // The attempts of each worker host the server starts: every call's options carry the user the attempt was handed.
    const handed: unknown[] = [];
    const start = StudioWorkerHost.start.bind(StudioWorkerHost);
    vi.spyOn(StudioWorkerHost, "start").mockImplementation(async (options) => {
      const host = await start(options);
      const attempts = (host as unknown as { attempts: { run: (...args: unknown[]) => Promise<unknown> } }).attempts;
      const run = attempts.run.bind(attempts);
      attempts.run = (...args: unknown[]) => {
        const attempt = args[2] as { options?: { studioServerAuthUser?: unknown } };
        handed.push(attempt.options !== undefined && Object.hasOwn(attempt.options, "studioServerAuthUser") ? attempt.options.studioServerAuthUser : "absent");
        return run(...args);
      };
      return host;
    });
    const env = { ...process.env, OMEGA_RUN_SOURCE: "check", OMEGA_DEPLOY_NAME: "" };
    const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env });
    cleanups.push(() => server.close());
    const as = (credential: string) => new StudioClient({ baseUrl: server.url, token: credential });
    return { server, handed, as };
  }

  it("a resume command reaches the resumed native run's attempt with the second principal, not the one who started the run", async () => {
    const { server, handed, as } = await nativeFixture();
    const alice = as("alice-cred");
    const thread = await alice.createThread({ entryId: "ask" });
    expect((await alice.runOnThread(thread.id, { input: "go" })).status).toBe("waiting");
    expect(handed.at(-1)).toEqual(ALICE_WITH_EMAIL);
    const before = handed.length;
    const answer = await post(`${server.url}/studio/v1/threads/${encodeURIComponent(thread.id)}/runs`, "bob-cred", { command: { resume: "yes" } });
    expect(answer.status, await answer.clone().text()).toBe(200);
    expect(handed.length).toBeGreaterThan(before);
    expect(handed.at(-1)).toEqual(BOB);
  });
});
