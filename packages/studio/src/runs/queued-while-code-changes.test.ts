// A run that is accepted while a saved change is not loaded yet (`omega dev`): it waits in the queue, can be stopped there, and
// starts on the new code, also when its own entry is what changed. Where that does not load any more, the run says so.
// A stand-in for the worker host, a function model, SQLite in a temp directory; no provider and no network.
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
import { StudioClient, type StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioDevControl } from "../worker/dev-control.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

/** The project as one save left it: every answer names the save. */
function project(root: string, save: string, loadError?: string): StudioProject {
  const model = functionModel({ id: "saved-model", respond: async () => `code of save ${save}` });
  const reader = agent({
    id: "reader",
    name: "Reader",
    model: model.id,
    instructions: `Answer as save ${save}.`,
    memory: false,
  });
  const definition = defineWorkflow({
    id: "desk",
    name: `Desk ${save}`,
    steps: [inputStep("input"), agentStep("read", reader), outputStep("final")],
    edges: [workflowEdge("input", "read"), workflowEdge("read", "final")],
  });
  const app = createOmega({ providers: [model], trace: new InMemoryTraceSink() });
  const about = {
    id: "desk",
    kind: "workflow",
    label: "Desk",
    source: { module: "./desk.ts", export: "workflow" },
  } as const;
  const entry: StudioProjectEntry =
    loadError === undefined
      ? {
          ...about,
          body: {
            workflow: definition.workflow,
            agents: [],
            tools: [],
            fixture: { workflow: definition.workflow, app, definition },
          },
        }
      : { ...about, loadError: { code: "syntax_error", message: loadError, hint: null } };
  return { name: "desks", root, source: "manifest", secretValues: [], entries: [entry] };
}

async function open() {
  const root = mkdtempSync(path.join(tmpdir(), "omega-studio-code-changes-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  let changing = false;
  let loaded: (next: StudioProject) => void = () => undefined;
  const first = project(root, "one");
  const dev = {
    project: first,
    info: () => ({ generation: 1, state: "ready" }) as ReturnType<StudioDevControl["info"]>,
    tracing: () => "off",
    recentEvents: () => [],
    subscribe: () => () => undefined,
    changing: () => changing,
    onProject: (listener) => {
      loaded = listener;
      return () => undefined;
    },
    onRunStarted: () => () => undefined,
    onSecretValues: () => () => undefined,
  } satisfies StudioDevControl;
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, dev });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "desk" });
  const view = (id: string) => client.getRun(id);
  return {
    client,
    view,
    /** Files were saved. */
    save: () => {
      changing = true;
    },
    /** The new worker has loaded them. */
    load: (save: string, loadError?: string) => {
      loaded(project(root, save, loadError));
      changing = false;
    },
    send: () =>
      client.send<StudioRunView>(
        "POST",
        `/studio/v1/threads/${thread.id}/runs`,
        { input: "How are things?" },
        { Prefer: "respond-async" },
      ),
    ends: async (id: string) => {
      await vi.waitFor(
        async () => expect(["succeeded", "failed"]).toContain((await view(id)).status),
        { timeout: 10_000 },
      );
      return view(id);
    },
  };
}
const quiet = () => new Promise((resolve) => setTimeout(resolve, 400));

describe("a run accepted while a saved change is not loaded yet", () => {
  it("waits, and starts on the code as it is then", async () => {
    const desk = await open();
    const before = await desk.ends((await desk.send()).id);
    expect(JSON.stringify(before.output)).toContain("code of save one");
    desk.save();
    const run = await desk.send();
    expect(run.status).toBe("queued");
    await quiet();
    expect((await desk.view(run.id)).status).toBe("queued");
    desk.load("two");
    const after = await desk.ends(run.id);
    expect([after.status, JSON.stringify(after.output)]).toEqual([
      "succeeded",
      expect.stringContaining("code of save two"),
    ]);
  });

  it("goes on waiting over a second save", async () => {
    const desk = await open();
    desk.save();
    const run = await desk.send();
    desk.load("two");
    desk.save();
    await quiet();
    desk.load("three");
    const after = await desk.ends(run.id);
    expect(after.status).toBe("succeeded");
    expect(JSON.stringify(after.output)).toMatch(/code of save (two|three)/u);
  });

  it("can be stopped before it starts", async () => {
    const desk = await open();
    desk.save();
    const run = await desk.send();
    await desk.client.cancel(run.id);
    desk.load("two");
    await quiet();
    expect((await desk.view(run.id)).status).toBe("cancelled");
  });

  it("says why it cannot start where its file does not load any more", async () => {
    const desk = await open();
    desk.save();
    const run = await desk.send();
    desk.load("two", "./desk.ts:3 has a syntax error");
    const after = await desk.ends(run.id);
    expect(after).toMatchObject({
      status: "failed",
      error: { message: expect.stringContaining("./desk.ts:3 has a syntax error") },
    });
  });
});
