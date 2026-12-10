// Two starts on one idle thread at the same instant (W5 fixtures: the real routes, runner and SQLite dev store;
// function models, deterministic). Each trial sends the pair together over two connections. In this process the
// gap between the busy check and the new run's first event is too short for the second start to land in it, so
// these pass without the admission too; the fake-detector for the race is the agent-server's double-texting test,
// where the first event crosses to the worker process (packages/agent-server/src/serve/double-texting.test.ts).
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, StudioClientError, type StudioMultitaskStrategy, type StudioRunView } from "@omega/studio-protocol";
import { startW5, type W5Server } from "../../e2e/run-protocol-project.js";
import { threadsBeingAdmitted } from "./thread-admission.js";

const servers: W5Server[] = [];
afterEach(async () => { await Promise.all(servers.splice(0).map((server) => server.close())); });
async function start(options: Parameters<typeof startW5>[0] = {}): Promise<W5Server> {
  const server = await startW5(options);
  servers.push(server);
  return server;
}

const TRIALS = 12;

/** Two clients, so the pair travels on two connections. */
function pair(w5: W5Server): [StudioClient, StudioClient] {
  return [new StudioClient({ baseUrl: w5.server.url, token: w5.server.token }), new StudioClient({ baseUrl: w5.server.url, token: w5.server.token })];
}

async function both(w5: W5Server, threadId: string, strategy: StudioMultitaskStrategy | undefined) {
  const [a, b] = pair(w5);
  const ask = (client: StudioClient, input: string) =>
    client.runOnThread(threadId, { input, ...(strategy === undefined ? {} : { multitaskStrategy: strategy }) }, { background: true });
  return Promise.allSettled([ask(a, "a"), ask(b, "b")]);
}

const accepted = (results: PromiseSettledResult<StudioRunView>[]) => results.flatMap((result) => (result.status === "fulfilled" ? [result.value] : []));
const refusals = (results: PromiseSettledResult<StudioRunView>[]) => results.flatMap((result) => (result.status === "rejected" ? [result.reason as unknown] : []));

/** Opens the slow entry's gate until every run has ended (a queued run's model waits on the gate once it starts). */
async function settle(w5: W5Server, runs: readonly StudioRunView[]): Promise<StudioRunView[]> {
  const deadline = Date.now() + 30_000;
  for (;;) {
    w5.gate.open();
    const views = await Promise.all(runs.map((run) => w5.client.getRun(run.id)));
    if (views.every((view) => !["running", "queued"].includes(view.status))) return views;
    if (Date.now() > deadline) throw new Error(`runs did not end: ${views.map((view) => view.status).join(", ")}`);
    await new Promise((resolve) => setTimeout(resolve, 10));
  }
}

describe("thread admission: two starts on one idle thread at once (function models, deterministic)", { timeout: 120_000 }, () => {
  it(`reject admits exactly one of the pair and refuses the other with 409 thread_busy, ${TRIALS} trials`, async () => {
    const w5 = await start();
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const thread = await w5.client.createThread({ entryId: "slow" });
      const results = await both(w5, thread.id, "reject");
      const refused = refusals(results);
      expect(accepted(results), `trial ${trial}`).toHaveLength(1);
      expect(refused).toHaveLength(1);
      expect(refused[0]).toBeInstanceOf(StudioClientError);
      expect([(refused[0] as StudioClientError).status, (refused[0] as StudioClientError).code]).toEqual([409, "thread_busy"]);
      await settle(w5, accepted(results));
      expect((await w5.client.threadRuns(thread.id)).runs).toHaveLength(1);
    }
    expect(threadsBeingAdmitted(w5.devStore)).toBe(0);
  });

  it(`enqueue runs the pair one after the other, never both at once, ${TRIALS} trials`, async () => {
    const w5 = await start();
    for (let trial = 0; trial < TRIALS; trial += 1) {
      const thread = await w5.client.createThread({ entryId: "slow" });
      const results = await both(w5, thread.id, "enqueue");
      const runs = accepted(results);
      expect(runs, `trial ${trial}`).toHaveLength(2);
      expect(runs.map((run) => run.status).sort()).toEqual(["queued", "running"]);
      const [first, second] = (await settle(w5, runs)).sort((x, y) => Date.parse(x.startedAt) - Date.parse(y.startedAt));
      expect([first!.status, second!.status]).toEqual(["succeeded", "succeeded"]);
      expect(Date.parse(second!.startedAt)).toBeGreaterThanOrEqual(Date.parse(first!.endedAt!));
    }
  });

  it("a server's default strategy applies to a thread run that names none and is recorded in its policy; a stateless run gets none", async () => {
    const w5 = await start({ defaultMultitaskStrategy: "enqueue" });
    const thread = await w5.client.createThread({ entryId: "slow" });
    const results = await both(w5, thread.id, undefined);
    const runs = accepted(results);
    expect(runs.map((run) => run.status).sort()).toEqual(["queued", "running"]);
    for (const run of runs) expect(run.policy).toMatchObject({ multitaskStrategy: "enqueue" });
    await settle(w5, runs);
    const stateless = await w5.client.run({ entry: "talk", input: "hi" });
    expect(stateless.policy?.multitaskStrategy ?? null).toBeNull();
  });

  it("without a default, a run that names none still runs beside a busy one (omega dev's behaviour is unchanged)", async () => {
    const w5 = await start();
    const thread = await w5.client.createThread({ entryId: "slow" });
    const runs = accepted(await both(w5, thread.id, undefined));
    expect(runs.map((run) => run.status)).toEqual(["running", "running"]);
    await settle(w5, runs);
  });
});
