// A queued run that fails before its first event, on a Postgres run store: no event of it can say why, so its policy row does, and
// every server on the database shows the reason, as a server on its own SQLite file does. Runs only when OMEGA_TEST_POSTGRES_URL
// names a database; the URL is never printed.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  agent,
  agentStep,
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  workflowEdge,
} from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, StudioProtocolError, type StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import * as runExecutor from "./executor.js";
import { dropPostgresStudioRunStoreSchema } from "./postgres-run-store.js";
import { openStudioRunStoreUrl } from "./run-store-url.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const SCHEMA = `omega_queued_reason_${String(process.pid)}`;
const MASKS = { key: Buffer.from("7".repeat(64), "hex"), deployment: "test-deployment" };
const GONE = { code: "worker_unavailable", message: "The project's worker is not running" };
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** One server on the shared database, with its own SQLite file, that executes one run at a time. */
async function boot(shared: boolean) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-studio-queued-reason-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let release!: () => void;
  const held = new Promise<void>((resolve) => {
    release = resolve;
  });
  const model = functionModel({ id: "held", respond: async () => (await held, "done") });
  const reader = agent({
    id: "reader",
    name: "Reader",
    model: model.id,
    instructions: "Answer.",
    memory: false,
  });
  const definition = defineWorkflow({
    id: "desk",
    name: "Desk",
    steps: [inputStep("input"), agentStep("read", reader), outputStep("final")],
    edges: [workflowEdge("input", "read"), workflowEdge("read", "final")],
  });
  const { workflow } = definition;
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const project: StudioProject = {
    name: "desks",
    root,
    source: "manifest",
    secretValues: [],
    entries: [
      {
        id: "desk",
        kind: "workflow",
        label: "Desk",
        source: { module: "./desk.ts", export: "workflow" },
        body: { workflow, agents: [], tools: [], fixture: { workflow, app, definition } },
      },
    ],
  };
  const location = path.join(root, "studio.sqlite");
  const external = shared
    ? await openStudioRunStoreUrl(url!, { schema: SCHEMA, masks: MASKS })
    : undefined;
  const devStore = await StudioDevStore.open({
    location,
    ...(external === undefined ? {} : { runs: external.runs, runStore: external.store }),
  });
  const server = await startStudioServer({
    project,
    devStore,
    maxConcurrentRuns: 1,
    ...(external === undefined ? {} : { sharedMasks: external.masks! }),
  });
  cleanups.push(async () => {
    release();
    await server.close();
    devStore.close();
    await external?.close();
  });
  return {
    devStore,
    release,
    client: new StudioClient({ baseUrl: server.url, token: server.token }),
  };
}

/** Starts a run that takes the only place and one that waits for it, whose start the worker then refuses. */
async function refusedStart(desk: Awaited<ReturnType<typeof boot>>): Promise<string> {
  const send = async () => {
    const thread = await desk.client.createThread({ entryId: "desk" });
    return desk.client.send<StudioRunView>(
      "POST",
      `/studio/v1/threads/${thread.id}/runs`,
      { input: "How are things?" },
      { Prefer: "respond-async" },
    );
  };
  await send();
  const waits = await send();
  expect(waits.status).toBe("queued");
  const refuse = vi
    .spyOn(runExecutor, "runStudioAttempt")
    .mockRejectedValue(new StudioProtocolError("worker_unavailable", GONE.message, 503));
  cleanups.push(() => refuse.mockRestore());
  desk.release();
  await vi.waitFor(() => expect(refuse).toHaveBeenCalled(), { timeout: 15_000 });
  return waits.id;
}

it("a queued run whose start is refused says why on a server's own SQLite file", async () => {
  const desk = await boot(false);
  const id = await refusedStart(desk);
  await vi.waitFor(
    async () =>
      expect(await desk.client.getRun(id)).toMatchObject({ status: "failed", error: GONE }),
    { timeout: 10_000 },
  );
}, 60_000);

describe.skipIf(url === undefined || url === "")(
  "on a Postgres run store (OMEGA_TEST_POSTGRES_URL)",
  () => {
    it("a queued run whose start is refused says why, on this server and on another", async () => {
      cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, SCHEMA));
      const desk = await boot(true);
      const other = await boot(true);
      const id = await refusedStart(desk);
      for (const { client } of [desk, other]) {
        await vi.waitFor(
          async () =>
            expect(await client.getRun(id)).toMatchObject({ status: "failed", error: GONE }),
          { timeout: 10_000 },
        );
      }
    }, 60_000);

    it("keeps the reason of a run that was queued without a policy, and what a stopper's row holds", async () => {
      cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, SCHEMA));
      const { devStore } = await boot(true);
      const policies = devStore.records.policies!;
      const at = "2026-01-01T00:00:00.000Z";
      await policies.markSeedError("bare", GONE, at);
      expect(await policies.get("bare")).toEqual({
        runId: "bare",
        createdAt: at,
        threadStateError: GONE,
      });
      const actor = { kind: "operator", display: "Operator" } as const;
      const control = { action: "stop", actor, at } as const;
      await policies.markStopped("stopped", control);
      await policies.markSeedError("stopped", GONE, at);
      expect(await policies.get("stopped")).toMatchObject({ threadStateError: GONE });
      expect(await policies.stoppedBy("stopped")).toEqual(control);
    }, 60_000);
  },
);
