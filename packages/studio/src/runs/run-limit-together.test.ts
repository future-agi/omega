// `--max-concurrent-runs` when requests arrive together: each asks for a place and takes it in one step, over the real routes,
// the real runner and the SQLite dev store (function models, deterministic). A run's process needs a moment to come up, as a
// worker or a bridge does: until its first event nothing else says that it is there.
import { tmpdir } from "node:os";
import type { StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { startW5, type W5Server, w5Project } from "../../e2e/run-protocol-project.js";

const servers: W5Server[] = [];
afterEach(async () => {
  await Promise.all(servers.splice(0).map((server) => server.close()));
});

/** The project with one more entry, `later`: its `slow` one, which `begin` lets start. */
async function serve(maxConcurrentRuns: number, begin: () => Promise<void>) {
  const { project, gate } = w5Project(tmpdir());
  const slow = project.entries.find((entry) => entry.id === "slow")!;
  const { app } = slow.body!.fixture as unknown as {
    app: { runWorkflow: (...input: unknown[]) => Promise<unknown>; resumeWorkflow: unknown };
  };
  const later = {
    runWorkflow: async (...input: unknown[]) => {
      await begin();
      return app.runWorkflow(...input);
    },
    resumeWorkflow: app.resumeWorkflow,
  };
  const entry = {
    ...slow,
    id: "later",
    body: { ...slow.body!, fixture: { ...slow.body!.fixture, app: later } },
  } as unknown as (typeof project.entries)[number];
  const server = await startW5({
    maxConcurrentRuns,
    project: { ...project, entries: [...project.entries, entry] },
  });
  servers.push(server);
  return { client: server.client, gate };
}

/** The most runs that went on at one time, from their stored start and end. */
const most = (runs: readonly StudioRunView[]): number =>
  Math.max(
    ...runs.map(
      ({ startedAt }) =>
        runs.filter((run) => run.startedAt <= startedAt && (run.endedAt ?? "~") > startedAt).length,
    ),
  );

describe("the run limit, when requests arrive together", { timeout: 60_000 }, () => {
  it.each(["runs", "one chat each"])(
    "six at once under a limit of two: two run, four wait as Queued, never more than two go on (%s)",
    async (way) => {
      const { client, gate } = await serve(
        2,
        () => new Promise((resolve) => setTimeout(resolve, 40)),
      );
      const six = Array.from({ length: 6 }, (_unused, index) => `${index}`);
      const threads =
        way === "runs"
          ? []
          : await Promise.all(six.map(() => client.createThread({ entryId: "later" })));
      const accepted = await Promise.all(
        six.map((input, index) =>
          threads[index] === undefined
            ? client.run({ entry: "later", input }, { background: true })
            : client.runOnThread(threads[index].id, { input }, { background: true }),
        ),
      );
      expect(accepted.map((run) => run.status).sort()).toEqual([
        ...["queued", "queued", "queued", "queued"],
        ...["running", "running"],
      ]);
      const ended = () => Promise.all(accepted.map((run) => client.getRun(run.id)));
      const opening = setInterval(() => gate.open(), 50);
      try {
        await expect
          .poll(async () => (await ended()).every((run) => run.status === "succeeded"), {
            timeout: 30_000,
          })
          .toBe(true);
      } finally {
        clearInterval(opening);
      }
      expect(most(await ended())).toBe(2);
    },
  );

  it("a run that does not start gives its place back", async () => {
    let entered = () => {};
    let refuse = (_error: Error) => {};
    const inside = new Promise<void>((resolve) => {
      entered = resolve;
    });
    const { client } = await serve(1, () => {
      entered();
      return new Promise<void>((_resolve, reject) => {
        refuse = reject;
      });
    });
    const failed = client.run({ entry: "later", input: "x" }, { background: true }).then(
      () => "started",
      (error: Error) => error.message,
    );
    await inside;
    // Its place is taken before its first event: the next run waits.
    const next = await client.run({ entry: "talk", input: "hello" }, { background: true });
    refuse(new Error("the process did not come up"));
    expect(next.status).toBe("queued");
    expect(await failed).not.toBe("started");
    await expect
      .poll(async () => (await client.getRun(next.id)).status, { timeout: 15_000 })
      .toBe("succeeded");
  });
});
