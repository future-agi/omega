// A run whose stored checkpoints are more than one read takes fails alone: a server starts on its store, one that was running
// when its server died included, lists it, serves, runs and forks the others, and deletes it. Real servers in process, on the
// SQLite store and, when OMEGA_TEST_POSTGRES_URL names a database, on the Postgres one. The read limit is lowered for the test.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  tool,
  toolStep,
  workflowEdge,
  workflowLoopEdge,
} from "@omega/core";
import { withStudioToken } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { openPostgresPool } from "./postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

vi.mock("./checkpoint-rows.js", async (original) => {
  const real = await original<typeof import("./checkpoint-rows.js")>();
  return {
    ...real,
    StoredCheckpointsReader: class extends real.StoredCheckpointsReader {
      constructor(inRow: ConstructorParameters<typeof real.StoredCheckpointsReader>[0]) {
        super(inRow, 200_000);
      }
    },
  };
});

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const TOKEN = "studio_unit_test_token_00000000000000000000";
const TOO_LARGE = /This run's stored checkpoints are too large to read/;
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** A loop whose passes each add `size` characters to every later checkpoint. */
const loop = { passes: 1, size: 10, done: 0 };
function project() {
  const page = tool({
    name: "page",
    description: "Read a page.",
    inputSchema: { type: "object", additionalProperties: true } as const,
    execute: async () => ({ rows: "r".repeat(loop.size), done: (loop.done += 1) >= loop.passes }),
  });
  const definition = defineWorkflow({
    id: "crawl",
    name: "Crawl",
    steps: [
      inputStep("in"),
      toolStep("fetch", page, { input: {} }),
      toolStep("more", page, { input: {} }),
      outputStep("out"),
    ],
    edges: [
      workflowEdge("in", "fetch"),
      workflowEdge("fetch", "more"),
      workflowLoopEdge("more", "fetch", {
        id: "again",
        until: { path: "output.content.done", equals: true },
        maxPasses: 100,
      }),
      workflowEdge("more", "out", { kind: "fallback" }),
    ],
  });
  const { workflow } = definition;
  const app = createOmega({ tools: [page], trace: new InMemoryTraceSink() });
  return {
    name: "large",
    root: process.cwd(),
    source: "manifest" as const,
    secretValues: [],
    entries: [
      {
        id: "crawl",
        kind: "workflow" as const,
        label: "Crawl",
        source: { module: "./entries/crawl.ts", export: "workflow" },
        body: {
          workflow,
          agents: [],
          tools: [],
          fixture: { workflow, app: app as never, definition: definition as never },
        },
      },
    ],
  };
}

function served(kind: "SQLite" | "Postgres") {
  const dir = mkdtempSync(path.join(tmpdir(), "omega-large-run-")),
    schema = `omega_large_run_${process.pid}`,
    location = path.join(dir, "studio.sqlite");
  cleanups.push(
    () => rmSync(dir, { recursive: true, force: true }),
    async () => {
      if (kind === "Postgres") await dropPostgresStudioRunStoreSchema(url!, schema);
    },
  );
  const start = async () => {
    const external =
      kind === "Postgres" ? await openStudioRunStoreUrl(url!, { schema }) : undefined;
    const devStore = await StudioDevStore.open(
      external === undefined
        ? { location }
        : { location, runs: external.runs, runStore: external.store },
    );
    const handle: StudioServerHandle = await startStudioServer({
      token: TOKEN,
      devStore,
      project: project(),
      ...(external?.masks === undefined ? {} : { sharedMasks: external.masks }),
    });
    let open = true;
    const stop = async () => {
      if (open) {
        open = false;
        await handle.close();
        devStore.close();
        await external?.close();
      }
    };
    cleanups.push(stop);
    const call = async (method: string, route: string, body?: unknown) => {
      const answer = await globalThis.fetch(
        handle.url + route,
        withStudioToken(TOKEN, {
          method,
          headers: { "content-type": "application/json", prefer: "respond-async" },
          ...(body === undefined ? {} : { body: JSON.stringify(body) }),
          signal: AbortSignal.timeout(60_000),
        }),
      );
      return { status: answer.status, body: (await answer.json()) as any };
    };
    return { stop, call };
  };
  /** The run as a server that died while running it left it. */
  const orphan = async (runId: string) => {
    const text = (run: string) =>
      `UPDATE studio_runs SET status = 'running', owner_pid = 999999999, owner_server = 'gone', owner_attempt = 'gone' WHERE id = ${run}`;
    if (kind === "Postgres") {
      const pool = await openPostgresPool(url!, schema, 1);
      try {
        await pool.query(text("$1"), [runId]);
      } finally {
        await pool.end();
      }
      return;
    }
    const store = await StudioDevStore.open({ location });
    store.sqlite.prepare(text("?")).run(runId);
    store.close();
  };
  return { start, orphan };
}

type Server = Awaited<ReturnType<ReturnType<typeof served>["start"]>>;

async function run(
  server: Server,
  passes: number,
  size: number,
): Promise<{ id: string; threadId: string }> {
  Object.assign(loop, { passes: passes * 2, size, done: 0 });
  const threadId = (await server.call("POST", "/studio/v1/threads", { entryId: "crawl" })).body
    .id as string;
  const started = await server.call("POST", `/studio/v1/threads/${threadId}/runs`, { input: "go" });
  const id = (started.body.run?.id ?? started.body.id) as string;
  await vi.waitFor(async () => expect((await statuses(server)).get(id)).toBe("succeeded"), {
    timeout: 60_000,
    interval: 200,
  });
  return { id, threadId };
}
const statuses = async (server: Server) => {
  const list = await server.call("GET", "/studio/v1/runs?limit=50");
  expect(list.status).toBe(200);
  return new Map(
    (list.body.runs as { id: string; status: string }[]).map((item) => [item.id, item.status]),
  );
};

describe.each(
  (["SQLite", "Postgres"] as const).filter(
    (kind) => kind === "SQLite" || (url !== undefined && url !== ""),
  ),
)("a run too large to read, %s", (kind) => {
  it("stops no server and no other run, and can be deleted", async () => {
    const { start, orphan } = served(kind);
    const first = await start();
    const small = await run(first, 2, 10),
      large = await run(first, 9, 20_000),
      died = await run(first, 9, 20_000);
    await first.stop();
    await orphan(died.id);

    const server = await start();
    expect(await statuses(server)).toEqual(
      new Map([
        [died.id, expect.stringMatching(/interrupted|succeeded/)],
        [large.id, "succeeded"],
        [small.id, "succeeded"],
      ]),
    );
    for (const { id } of [large, died]) {
      const answer = await server.call("GET", `/studio/v1/runs/${id}`);
      expect(answer.status).toBe(500);
      expect(answer.body.error.message).toMatch(TOO_LARGE);
      expect((await server.call("GET", `/studio/v1/runs/${id}/totals`)).status).toBe(200);
    }
    const view = await server.call("GET", `/studio/v1/runs/${small.id}`);
    expect(view.status).toBe(200);
    expect(view.body.steps).toHaveLength(6);
    expect(
      (
        await server.call("POST", `/studio/v1/runs/${small.id}/fork`, {
          checkpointId: view.body.checkpoints[2].id,
        })
      ).status,
    ).toBeLessThan(300);
    const later = await run(server, 1, 10);
    expect((await server.call("GET", `/studio/v1/runs/${later.id}`)).body.status).toBe("succeeded");
    const threads = await server.call("GET", "/studio/v1/threads?limit=50");
    expect(threads.body.threads.map((item: { id: string }) => item.id)).toEqual(
      expect.arrayContaining([small, large, died, later].map((item) => item.threadId)),
    );
    expect(
      (
        await server.call(
          "GET",
          "/studio/v1/runs/analytics?since=2020-01-01T00:00:00.000Z&until=2100-01-01T00:00:00.000Z",
        )
      ).status,
    ).not.toBe(500);

    expect((await server.call("DELETE", `/studio/v1/runs/${large.id}`)).status).toBe(200);
    expect((await server.call("DELETE", `/studio/v1/threads/${died.threadId}`)).status).toBe(200);
    const left = await statuses(server);
    expect([left.has(large.id), left.has(died.id), left.has(small.id), left.has(later.id)]).toEqual(
      [false, false, true, true],
    );
  }, 180_000);
});
