// A state update or a fork from a non-head checkpoint copies that checkpoint's state into a new run, so, like a run start
// from one, it needs the thread-read decision (getThreadState) as well as its own write decision. Real startAgentServer
// + a project policy.
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { startAgentServer } from "./agent-server.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture/", import.meta.url));
const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const TOKEN = "synthetic-checkpoint-writes-token-0000000000000000";
const SECRET = "SOURCE-CHECKPOINT-SECRET";
const cleanups: Array<() => unknown | Promise<unknown>> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

/** `runner` may write but not read thread state or history (403, or 404 for `hidden`); `reader` may do both. */
const POLICY = `
  export const auth = {
    authenticate: ({ headers }) => ({ kind: 'user', id: String(headers['x-fixture-user'] ?? 'reader') }),
    auth: { '*': ({ principal, operationId }) => {
      const reads = operationId === 'getThreadState' || operationId === 'getThreadHistory';
      if (reads && principal.id === 'runner') return { allow: false, status: 403, reason: 'No thread reads' };
      if (reads && principal.id === 'hidden') return { allow: false, status: 404, reason: 'Not found' };
      return { allow: true };
    } }
  };
`;

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "checkpoint-writes-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  await cp(FIXTURE, dir, { recursive: true });
  const config = JSON.parse(await readFile(path.join(dir, "omega.studio.json"), "utf8"));
  await writeFile(path.join(dir, "omega.studio.json"), JSON.stringify({ ...config, auth: { path: "./auth.mjs:auth" } }));
  await writeFile(path.join(dir, "auth.mjs"), POLICY);
  const server = await startAgentServer({ projectPath: dir, port: 0, token: TOKEN, storePath: path.join(dir, "runs.sqlite"), env: { ...process.env, OMEGA_RUN_SOURCE: "check" } });
  cleanups.push(() => server.close());
  const send = async (user: string, method: string, route: string, body?: unknown) => {
    const response = await fetch(server.url + route, {
      method, headers: { "x-fixture-user": user, ...(body === undefined ? {} : { "content-type": "application/json" }) },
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
    return { earlier: first.json.checkpoints[0].id as string, head: second.json.checkpoints.at(-1).id as string, first: first.json.id as string, second: second.json.id as string };
  };
  const runCount = async (threadId: string) => ((await studio("reader", "GET", `/threads/${threadId}/runs?limit=100`)).json.runs as unknown[]).length;
  return { send, studio, twoTurns, runCount };
}

const values = { note: "edited" };
type Write = { readonly name: string; readonly route: (t: { thread: string; first: string }) => string; readonly body: (id: string) => unknown };
const WRITES: Write[] = [
  { name: "Studio updateThreadState", route: t => `/studio/v1/threads/${t.thread}/state`, body: id => ({ values, asNode: "input", checkpointId: id }) },
  { name: "wire update_state (checkpoint_id)", route: t => `/threads/${t.thread}/state`, body: id => ({ values, as_node: "input", checkpoint_id: id }) },
  { name: "wire update_state (checkpoint object)", route: t => `/threads/${t.thread}/state`, body: id => ({ values, as_node: "input", checkpoint: { checkpoint_id: id, checkpoint_ns: "" } }) },
  { name: "Studio forkRun with a patch", route: t => `/studio/v1/runs/${t.first}/fork`, body: id => ({ checkpointId: id, patch: [{ nodeId: "input", op: "add", path: "/note", value: "edited" }] }) },
  { name: "Studio forkRun replay", route: t => `/studio/v1/runs/${t.first}/fork`, body: id => ({ checkpointId: id }) }
];

describe("a state update or fork from a non-head checkpoint needs the thread-read decision", () => {
  for (const write of WRITES) {
    it(`${write.name}: a caller allowed to write but not to read is refused with nothing written and nothing shown; one allowed both succeeds`, async () => {
      const { send, twoTurns, runCount } = await serve();
      const { earlier, first } = await twoTurns("cw");
      const route = write.route({ thread: "cw", first });
      const before = await runCount("cw");
      for (const [user, status] of [["runner", 403], ["hidden", 404]] as const) {
        const refused = await send(user, "POST", route, write.body(earlier));
        expect(refused.status, `${user}: ${refused.text}`).toBe(status);
        expect(refused.text).not.toContain(SECRET);
        expect(refused.text).not.toContain(earlier);
        expect(refused.text).not.toContain("edited");
      }
      expect(await runCount("cw")).toBe(before);
      const allowed = await send("reader", "POST", route, write.body(earlier));
      expect(allowed.status, allowed.text).toBeLessThan(300);
      expect(await runCount("cw")).toBe(before + 1);
    }, 60_000);
  }

  it("an unknown, foreign or stale id is refused for a caller who cannot read, identically to an earlier one", async () => {
    const { send, twoTurns } = await serve();
    const mine = await twoTurns("cw-mine");
    const other = await twoTurns("cw-other");
    const answers = new Set<string>();
    for (const id of [mine.earlier, "no-such-checkpoint", other.earlier, other.head]) {
      const refused = await send("runner", "POST", "/studio/v1/threads/cw-mine/state", { values, asNode: "input", checkpointId: id });
      expect(refused.status, id).toBe(403);
      answers.add(refused.text);
    }
    const wire = await send("runner", "POST", "/threads/cw-mine/state", { values, as_node: "input", checkpoint_id: mine.earlier });
    expect(wire.status).toBe(403);
    expect(answers.size).toBe(1);
  }, 60_000);

  it("a state update that names the current head, or no checkpoint, is unchanged for a caller who cannot read", async () => {
    const { send, twoTurns, runCount } = await serve();
    const { head } = await twoTurns("cw-head");
    const before = await runCount("cw-head");
    const named = await send("runner", "POST", "/studio/v1/threads/cw-head/state", { values, asNode: "input", checkpointId: head });
    // Allowed by the read decision: Studio itself may still refuse a finished checkpoint, but never as a read refusal.
    expect(named.text).not.toContain("permission to read");
    if (named.status < 300) expect(await runCount("cw-head")).toBe(before + 1);
    else expect(named.status).not.toBe(403);
    const plain = await send("runner", "POST", "/threads/cw-head/state", { values, as_node: "input" });
    expect(plain.status).not.toBe(403);
  }, 60_000);

  it("a batch item cannot name a checkpoint on either surface", async () => {
    const { send, twoTurns, runCount } = await serve();
    const { earlier } = await twoTurns("cw-batch");
    const before = await runCount("cw-batch");
    for (const [route, body] of [
      ["/studio/v1/runs/batch", { runs: [{ entry: "greet", input: { name: "x" }, checkpointId: earlier }] }],
      ["/runs/batch", { runs: [{ assistant_id: "greet", input: { name: "x" }, checkpoint_id: earlier }] }]
    ] as const) {
      const refused = await send("reader", "POST", route, body);
      expect(refused.status, route).toBeGreaterThanOrEqual(400);
      expect(refused.text).not.toContain(SECRET);
    }
    expect(await runCount("cw-batch")).toBe(before);
  }, 60_000);
});
