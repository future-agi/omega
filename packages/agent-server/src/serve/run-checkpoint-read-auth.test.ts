// A run that starts from a non-head checkpoint copies that checkpoint's node state into the new run, so it needs the
// thread-read decision (getThreadState) as well as the run-start decision. Real startAgentServer + a project policy.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-checkpoint-read-token-000000000000000000";
const SECRET = "SOURCE-CHECKPOINT-SECRET";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/**
 * Users: `nostart` may read but not start runs (403); `runner` may start runs but not read thread state or history (403, or 404 for `hidden`); `reader` may do both.
 * The policy sees only the operation, never the request body.
 */
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: String(headers['x-fixture-user'] ?? 'reader') }),
    auth: { '*': ({ principal, operationId }) => {
      const reads = operationId === 'getThreadState' || operationId === 'getThreadHistory';
      if (reads && principal.id === 'runner') return { allow: false, status: 403, reason: 'No thread reads' };
      if (principal.id === 'nostart' && operationId.startsWith('createThreadRun')) return { allow: false, status: 403, reason: 'No run starts' };
      if (reads && principal.id === 'hidden') return { allow: false, status: 404, reason: 'Not found' };
      return { allow: true };
    } }
  };
`;

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "checkpoint-read-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const config = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8"));
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...config, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const send = async (user: string, method: string, route: string, body?: unknown, extra: Record<string, string> = {}) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-fixture-user": user, ...extra, ...(body === undefined ? {} : { "content-type": "application/json" }) },
      ...(body === undefined ? {} : { body: JSON.stringify(body) }), signal: AbortSignal.timeout(20_000)
    });
    const text = await response.text();
    let json: any;
    try { json = text === "" ? undefined : JSON.parse(text); } catch { json = undefined; }
    return { status: response.status, text, json };
  };
  const studio = (user: string, method: string, route: string, body?: unknown) => send(user, method, `/studio/v1${route}`, body);
  /** A thread with two finished runs: the earlier run's first checkpoint, and the head (the newest run's last checkpoint). */
  const twoTurns = async (threadId: string) => {
    expect((await studio("reader", "POST", "/threads", { threadId })).status).toBe(201);
    const first = await studio("reader", "POST", `/threads/${threadId}/runs`, { input: { name: SECRET } });
    expect(first.status).toBe(200);
    const second = await studio("reader", "POST", `/threads/${threadId}/runs`, { input: { name: "Bo" } });
    expect(second.status).toBe(200);
    return { earlier: first.json.checkpoints[0].id as string, head: second.json.checkpoints.at(-1).id as string, first: first.json.id as string };
  };
  const runCount = async (threadId: string) => ((await studio("reader", "GET", `/threads/${threadId}/runs?limit=100`)).json.runs as unknown[]).length;
  return { send, studio, twoTurns, runCount };
}

type Start = { readonly name: string; readonly route: (thread: string) => string; readonly body: (id: string) => unknown };
const studioBody = (id: string) => ({ input: { name: "Di" }, checkpointId: id });
const wireBody = (id: string) => ({ assistant_id: "greet", input: { name: "Di" }, checkpoint_id: id });
const wireNested = (id: string) => ({ assistant_id: "greet", input: { name: "Di" }, checkpoint: { checkpoint_id: id, checkpoint_ns: "" } });
const STARTS: Start[] = [
  { name: "Studio createThreadRun", route: t => `/studio/v1/threads/${t}/runs`, body: studioBody },
  { name: "Studio createThreadRunStream", route: t => `/studio/v1/threads/${t}/runs/stream`, body: studioBody },
  { name: "wire runs.create", route: t => `/threads/${t}/runs`, body: wireBody },
  { name: "wire runs.wait", route: t => `/threads/${t}/runs/wait`, body: wireBody },
  { name: "wire runs.stream", route: t => `/threads/${t}/runs/stream`, body: wireBody },
  { name: "wire runs.wait (checkpoint object)", route: t => `/threads/${t}/runs/wait`, body: wireNested }
];

describe("a run from a non-head checkpoint needs the thread-read decision", () => {
  for (const start of STARTS) {
    it(`${start.name}: a caller allowed to start but not to read is refused with nothing started; one allowed both succeeds`, async () => {
      const { send, twoTurns, runCount } = await serve();
      const { earlier } = await twoTurns("cp-r");
      const before = await runCount("cp-r");
      for (const [user, status] of [["runner", 403], ["hidden", 404]] as const) {
        const refused = await send(user, "POST", start.route("cp-r"), start.body(earlier));
        expect(refused.status, `${user}: ${refused.text}`).toBe(status);
        expect(refused.text).not.toContain(SECRET);
        expect(refused.text).not.toContain(earlier);
      }
      expect(await runCount("cp-r")).toBe(before);
      const allowed = await send("reader", "POST", start.route("cp-r"), start.body(earlier));
      expect(allowed.status, allowed.text).toBe(200);
      expect(await runCount("cp-r")).toBe(before + 1);
    }, 60_000);
  }

  it("a caller denied the run start is refused whatever checkpoint they name, even with the read allowed", async () => {
    const { send, twoTurns, runCount } = await serve();
    const { earlier, head } = await twoTurns("cp-nostart");
    const before = await runCount("cp-nostart");
    for (const id of [earlier, head]) {
      expect((await send("nostart", "POST", "/studio/v1/threads/cp-nostart/runs", studioBody(id))).status).toBe(403);
      expect((await send("nostart", "POST", "/threads/cp-nostart/runs/wait", wireBody(id))).status).toBe(403);
    }
    expect(await runCount("cp-nostart")).toBe(before);
  }, 60_000);

  it("a command beside any checkpoint id (earlier, head, foreign, unknown) is one fixed 422 that resumes nothing and echoes nothing", async () => {
    const { send, twoTurns } = await serve();
    const mine = await twoTurns("cp-cmd");
    const other = await twoTurns("cp-cmd-other");
    const answers = new Set<string>();
    for (const id of [mine.earlier, mine.head, other.earlier, "no-such-checkpoint"]) {
      for (const route of ["/threads/cp-cmd/runs/wait", "/threads/cp-cmd/runs/stream", "/threads/cp-cmd/runs"]) {
        const refused = await send("reader", "POST", route, { assistant_id: "greet", command: { resume: "yes" }, checkpoint_id: id });
        expect(refused.status, `${route} ${id}`).toBe(422);
        expect(refused.text).not.toContain(id);
        answers.add(refused.text);
      }
    }
    expect(answers.size).toBe(1);
  }, 60_000);

  it("an unknown, foreign or malformed id takes the thread-read decision too, and answers the same as an earlier one", async () => {
    const { send, twoTurns } = await serve();
    const mine = await twoTurns("cp-mine");
    const other = await twoTurns("cp-other");
    const answers = [];
    for (const id of [mine.earlier, "no-such-checkpoint", other.earlier, other.head]) {
      const refused = await send("runner", "POST", "/studio/v1/threads/cp-mine/runs", studioBody(id));
      expect(refused.status, id).toBe(403);
      answers.push(refused.text);
    }
    expect(new Set(answers).size).toBe(1);
  }, 60_000);

  it("the previous head, once another checkpoint was written, is not the head: refused with nothing started", async () => {
    const { send, studio, twoTurns, runCount } = await serve();
    const { head } = await twoTurns("cp-stale");
    expect((await studio("reader", "POST", "/threads/cp-stale/runs", { input: { name: "Cy" } })).status).toBe(200);
    const before = await runCount("cp-stale");
    expect((await send("runner", "POST", "/studio/v1/threads/cp-stale/runs", studioBody(head))).status).toBe(403);
    expect((await send("runner", "POST", "/threads/cp-stale/runs/wait", wireBody(head))).status).toBe(403);
    expect(await runCount("cp-stale")).toBe(before);
  }, 60_000);

  it("the current head stays under the run-start decision alone", async () => {
    const { send, twoTurns } = await serve();
    // A start moves the head, so each route gets its own thread.
    const studioHead = (await twoTurns("cp-head-studio")).head, wireHead = (await twoTurns("cp-head-wire")).head;
    expect((await send("runner", "POST", "/studio/v1/threads/cp-head-studio/runs", studioBody(studioHead))).status).toBe(200);
    expect((await send("runner", "POST", "/threads/cp-head-wire/runs/wait", wireBody(wireHead))).status).toBe(200);
  }, 60_000);

  it("a run with no checkpoint is unchanged for a caller who cannot read", async () => {
    const { send, twoTurns } = await serve();
    await twoTurns("cp-plain");
    expect((await send("runner", "POST", "/studio/v1/threads/cp-plain/runs", { input: { name: "Ed" } })).status).toBe(200);
    expect((await send("runner", "POST", "/threads/cp-plain/runs/wait", { assistant_id: "greet", input: { name: "Ed" } })).status).toBe(200);
  }, 60_000);

  it("the private read-decision and preset-target headers are the front's alone: ones sent by a caller are dropped", async () => {
    const { send, twoTurns } = await serve();
    const { earlier } = await twoTurns("cp-forge");
    expect((await send("reader", "POST", "/studio/v1/threads/cp-forge/runs", studioBody(earlier), { "x-omega-checkpoint-read": "403" })).status).toBe(200);
    expect((await send("reader", "POST", "/studio/v1/threads/cp-forge/runs", studioBody(earlier), { "x-omega-checkpoint-read": "403", "x-omega-preset-target": "0" })).status).toBe(200);
  }, 60_000);

  it("a batch item cannot start from a checkpoint", async () => {
    const { send, twoTurns, runCount } = await serve();
    const { earlier } = await twoTurns("cp-batch");
    const before = await runCount("cp-batch");
    const refused = await send("runner", "POST", "/studio/v1/runs/batch", { runs: [{ entry: "greet", input: { name: "x" }, checkpointId: earlier }] });
    expect(refused.status).toBeGreaterThanOrEqual(400);
    expect(refused.text).not.toContain(SECRET);
    expect(await runCount("cp-batch")).toBe(before);
  }, 60_000);
});
