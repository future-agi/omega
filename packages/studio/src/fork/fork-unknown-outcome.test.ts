// A run that was cut off in a tool call ends failed when it is continued, and its error names the fork as the way on. The
// fork is taken here as the text says. Local tools and a journal in memory only; no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  createOmega,
  defineWorkflow,
  InMemoryOmegaDurableTaskJournalStore,
  InMemoryTraceSink,
  inputStep,
  tool,
  toolStep,
} from "@omega/core";
import { StudioClient } from "@omega/studio-protocol";
import { afterEach, expect, it, vi } from "vitest";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

it("a run cut off in a tool call names the fork when it is continued, and the fork repeats only that step", async () => {
  const root = mkdtempSync(path.join(tmpdir(), "omega-studio-unknown-outcome-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const calls: string[] = [];
  const step = (name: string) =>
    toolStep(
      name,
      tool({
        name,
        description: `Step: ${name}.`,
        inputSchema: { id: "string" },
        execute: ({ id }: { id: string }) => {
          calls.push(name);
          return calls.join() === "charge,ship" ? new Promise(() => undefined) : { id };
        },
      }),
      { arguments: { id: "{{input.id}}" } },
    );
  const definition = defineWorkflow({
    id: "order",
    name: "Order",
    steps: [inputStep(), step("charge"), step("ship")],
  });
  const app = createOmega({
    trace: new InMemoryTraceSink(),
    journal: { store: new InMemoryOmegaDurableTaskJournalStore(), runId: "orders" },
  });
  const { workflow } = definition;
  const entry: StudioProjectEntry = {
    id: "order",
    kind: "workflow",
    label: "order",
    source: { module: "./order.ts", export: "workflow" },
    body: { workflow, agents: [], tools: [], fixture: { workflow, app, definition } },
  };
  const start = async () => {
    const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
    const server = await startStudioServer({
      project: { name: "orders", root, source: "manifest", secretValues: [], entries: [entry] },
      devStore,
    });
    cleanups.push(async () => {
      await server.close().catch(() => undefined); // the first one reports the run it could not save any more
      devStore.close();
    });
    return {
      client: new StudioClient({ baseUrl: server.url, token: server.token }),
      devStore,
    };
  };

  const first = await start();
  const run = await first.client.run({ entry: "order", input: { id: "o1" } }, { background: true });
  await vi.waitFor(() => expect(calls).toEqual(["charge", "ship"]));
  // As after a kill: the record still says running, and names a server that is gone.
  first.devStore.sqlite
    .prepare("UPDATE studio_runs SET owner_server = 'gone', owner_attempt = 'gone' WHERE id = ?")
    .run(run.id);

  const { client } = await start();
  const continued = await client.continueRun(run.id);
  expect([continued.status, continued.output]).toEqual([
    "failed",
    {
      error: expect.stringMatching(
        /^Durable tool step .+ If it may run again, go on from this run's last checkpoint, which calls the tool again: under omega serve and omega dev fork it,/u,
      ),
    },
  ]);
  expect(calls).toEqual(["charge", "ship"]);
  await expect(client.continueRun(run.id)).rejects.toThrow("there is nothing to continue");
  const { run: forked } = await client.fork(run.id, {
    checkpointId: continued.checkpoints.at(-1)!.id,
  });
  expect(forked.status).toBe("succeeded");
  expect(calls).toEqual(["charge", "ship", "ship"]);
}, 30_000);
