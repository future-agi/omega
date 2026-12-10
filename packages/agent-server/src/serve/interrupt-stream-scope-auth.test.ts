// The interrupt stream under a scope-returning policy, through the real front, proxy, Studio, worker and SQLite store.
import { cp, mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { StudioDevStore } from "@omega/studio";
import { afterEach, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });
const TOKEN = "synthetic-interrupt-stream-scope-token-0000000000000";
const at = "2026-01-01T00:00:00.000Z";
const forged = { "x-omega-thread-scope": JSON.stringify({ owner: "bob" }) };

// Header identities are deterministic test credentials, not a production authentication example.
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: typeof headers['x-fixture-user'] === 'string' ? headers['x-fixture-user'] : 'alice' }),
    auth: { '*': request => {
      const user = request.principal.id;
      if (request.operationId === 'createThread') return { allow: true, metadata: { owner: user } };
      if (['listInterrupts', 'streamInterrupts'].includes(request.operationId)) {
        if (user === 'plain') return { allow: true };
        if (user === 'bad') return { allow: true, filter: { owner: 5 } };
        return { allow: true, filter: { owner: user } };
      }
      return { allow: true };
    } }
  };
`;

interface Frame { readonly id: string | undefined; readonly kind: string; readonly data: Record<string, unknown> }
const frameRun = (frame: Frame) => (frame.data.interrupt as { runId?: unknown } | undefined)?.runId;

async function fixture(withPolicy = true) {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "interrupt-stream-scope-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  await writeFile(path.join(dir, "entries/review.ts"), `
    import { approvalStep, createOmega, defineWorkflow, InMemoryTraceSink, inputStep, outputStep } from '@omega/core';
    export const workflow = defineWorkflow({ id: 'review', name: 'Review', steps: [inputStep('input'),
      approvalStep('review', { approvalId: 'review', reason: 'Fixture approval' }), outputStep('final')] });
    export const app = createOmega({ trace: new InMemoryTraceSink() });
  `);
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({
    entries: [{ id: "review", kind: "workflow", module: "./entries/review.ts", export: "workflow" }],
    ...(withPolicy ? { auth: { path: "./auth.mjs:auth" } } : {})
  }));
  if (withPolicy) await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const storePath = path.join(dir, "runs.sqlite");
  const seed = await StudioDevStore.open({ location: storePath });
  // A caller-set owner value cannot plant an unstamped thread in Alice's scope.
  seed.threads.create({ id: "planted", entryId: null, name: "planted", metadata: { owner: "alice" }, createdAt: at, updatedAt: at });
  seed.close();
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath, env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const headers = (user: string | undefined, extra: Record<string, string> = {}) =>
    ({ authorization: `Bearer ${TOKEN}`, ...(user === undefined ? {} : { "x-fixture-user": user }), ...extra });
  const call = (method: string, pathname: string, user: string | undefined, body?: unknown) => fetch(server.url + pathname, {
    method, headers: { ...headers(user), ...(body === undefined ? {} : { "content-type": "application/json" }) },
    ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(15_000)
  });
  const create = async (user: string | undefined) => {
    const response = await call("POST", "/studio/v1/threads", user, { metadata: { owner: "caller-controlled" } });
    expect(response.status).toBe(201);
    return (await response.json()).id as string;
  };
  // Synchronous POST returns once the run waits on its approval, so its interrupt exists.
  const wait = async (user: string | undefined, threadId: string | null) => {
    const response = await call("POST", threadId === null ? "/studio/v1/runs" : `/studio/v1/threads/${encodeURIComponent(threadId)}/runs`,
      user, { entry: "review", input: "Ada" });
    expect(response.status).toBe(200);
    const body = await response.json() as { id: string; status: string };
    expect(body.status).toBe("waiting");
    return body.id;
  };
  /** Opens the interrupt stream; frames accumulate until the returned close is called. */
  const follow = async (user: string | undefined, extra: Record<string, string> = {}) => {
    const controller = new AbortController();
    const response = await fetch(server.url + "/studio/v1/interrupts/stream", { headers: headers(user, extra), signal: controller.signal });
    const held = { status: response.status, type: response.headers.get("content-type") ?? "", text: "", frames: [] as Frame[] };
    if (response.status !== 200) { held.text = await response.text(); return held; }
    const reader = response.body!.getReader(), decoder = new TextDecoder();
    let buffer = "";
    const pump = (async () => {
      for (;;) {
        const { value, done } = await reader.read().catch(() => ({ value: undefined, done: true as const }));
        if (done) return;
        buffer += decoder.decode(value, { stream: true });
        let end: number;
        while ((end = buffer.indexOf("\n\n")) >= 0) {
          const block = buffer.slice(0, end); buffer = buffer.slice(end + 2);
          held.text += block + "\n\n";
          const field = (name: string) => block.split("\n").find(line => line.startsWith(`${name}: `))?.slice(name.length + 2);
          const kind = field("event"), data = field("data");
          if (kind !== undefined && data !== undefined) held.frames.push({ id: field("id"), kind, data: JSON.parse(data) as Record<string, unknown> });
        }
      }
    })();
    cleanups.push(async () => { controller.abort(); await pump; });
    await expect.poll(() => held.frames.some(frame => frame.kind === "studio.replayed"), { timeout: 10_000 }).toBe(true);
    return held;
  };
  return { call, create, wait, follow, storePath };
}

type Fixture = Awaited<ReturnType<typeof fixture>>;
async function populate(f: Fixture) {
  const aliceThread = await f.create("alice"), bobThread = await f.create("bob");
  const alice = await f.wait("alice", aliceThread), bob = await f.wait("bob", bobThread);
  const planted = await f.wait("alice", "planted"), stateless = await f.wait("alice", null);
  return { aliceThread, bobThread, alice, bob, planted, stateless, all: [alice, bob, planted, stateless].sort() };
}
const streamRuns = (held: { frames: Frame[] }) => [...new Set(held.frames.filter(frame => frame.kind.startsWith("interrupt.")).map(frameRun))].sort();

it("a nonowner's interrupt stream replays no foreign pending approvals, and forged scope headers cannot widen it", async () => {
  const f = await fixture(), rows = await populate(f);
  expect(streamRuns(await f.follow("alice"))).toEqual([rows.alice]);
  expect(streamRuns(await f.follow("bob"))).toEqual([rows.bob]);
  const nobody = await f.follow("nobody");
  expect(streamRuns(nobody)).toEqual([]);
  for (const id of rows.all) expect(nobody.text).not.toContain(id);
  expect(streamRuns(await f.follow("alice", forged))).toEqual([rows.alice]);
  expect(streamRuns(await f.follow("plain", forged))).toEqual(rows.all);
}, 60_000);

it("live interrupt events reach only the stream whose scope covers the run", async () => {
  const f = await fixture();
  const aliceThread = await f.create("alice"), bobThread = await f.create("bob");
  const alice = await f.follow("alice"), bob = await f.follow("bob"), plain = await f.follow("plain");
  const bobRun = await f.wait("bob", bobThread), aliceRun = await f.wait("alice", aliceThread);
  await expect.poll(() => streamRuns(alice), { timeout: 10_000 }).toEqual([aliceRun]);
  await expect.poll(() => streamRuns(bob), { timeout: 10_000 }).toEqual([bobRun]);
  await expect.poll(() => streamRuns(plain), { timeout: 10_000 }).toEqual([aliceRun, bobRun].sort());
  // Events arrive in sequence order: Bob's earlier event never reached Alice before her own.
  expect(alice.text).not.toContain(bobRun);
  expect(bob.text).not.toContain(aliceRun);
}, 60_000);

it("the stream observes current stamps, and a deleted parent thread fails closed", async () => {
  const f = await fixture();
  const thread = await f.create("alice"), runId = await f.wait("alice", thread);
  expect(streamRuns(await f.follow("alice"))).toEqual([runId]);
  const store = await StudioDevStore.open({ location: f.storePath });
  try {
    store.threads.update(thread, { metadata: { owner: "bob", "omega:stamped": ["owner"] } }, at);
    expect(streamRuns(await f.follow("alice"))).toEqual([]);
    expect(streamRuns(await f.follow("bob"))).toEqual([runId]);
    store.threads.delete(thread);
    expect(streamRuns(await f.follow("bob"))).toEqual([]);
    expect(streamRuns(await f.follow("plain"))).toEqual([runId]);
  } finally { store.close(); }
}, 60_000);

it("a malformed stream filter refuses with 403 before any event", async () => {
  const f = await fixture(), rows = await populate(f);
  const refused = await f.follow("bad");
  expect(refused.status).toBe(403);
  expect(refused.type).not.toContain("text/event-stream");
  for (const id of rows.all) expect(refused.text).not.toContain(id);
  expect(refused.text).not.toContain("interrupt.created");
}, 60_000);

it("with no authorization handler the stream stays unscoped and ignores client scope headers", async () => {
  const f = await fixture(false), rows = await populate(f);
  expect(streamRuns(await f.follow(undefined, forged))).toEqual(rows.all);
}, 60_000);
