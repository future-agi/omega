// A state edit that sends a hidden value back as it was shown keeps the value: through the real routes, a file-backed store and a
// workflow whose next step needs it. No model and no network.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import {
  type AgentWorkflow,
  createOmega,
  defineWorkflow,
  InMemoryTraceSink,
  inputStep,
  outputStep,
  workflowEdge,
} from "@omega/core";
import { StudioClient, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import type { StudioProject, StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const OPENS = "gate-7f3a-for-tests";
const MAIL = "mail-51c0-for-tests";
const PAY = "pay-9e2b-for-tests";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

interface Held {
  access: Record<string, unknown>;
  creds: { name: string; key: string }[];
  more: Record<string, unknown>;
}
const LIST = [
  { name: "mail", key: MAIL },
  { name: "pay", key: PAY },
];
const HELD: Held = {
  access: { region: "north", key: OPENS, hints: [`use ${OPENS}`] },
  creds: LIST,
  more: { list: LIST, other: 1 },
};

async function open(held = HELD) {
  const root = mkdtempSync(path.join(tmpdir(), "omega-studio-kept-hidden-"));
  cleanups.push(() => rmSync(root, { recursive: true, force: true }));
  const definition = defineWorkflow({
    id: "gate",
    name: "Gate",
    steps: [inputStep("start"), outputStep("out", { inputFrom: "state" })],
    edges: [workflowEdge("start", "out")],
  });
  const workflow: AgentWorkflow = {
    ...definition.workflow,
    state: {
      channels: {
        access: { reducer: "last", default: held.access },
        creds: { reducer: "last", default: held.creds },
        more: { reducer: "merge", default: held.more },
        seen: { reducer: "append", default: ["seed"] },
      },
    },
  };
  const app = createOmega({ trace: new InMemoryTraceSink() });
  const entry: StudioProjectEntry = {
    id: "gate",
    kind: "workflow",
    label: "Gate",
    source: { module: "./gate.ts", export: "workflow" },
    body: {
      workflow,
      agents: [],
      tools: [],
      fixture: {
        workflow,
        app: app as never,
        definition: { ...definition, workflow } as never,
      },
    },
  };
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const project: StudioProject = {
    name: "gates",
    root,
    source: "manifest",
    secretValues: [OPENS, MAIL, PAY],
    entries: [entry],
  };
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => {
    await server.close();
    devStore.close();
  });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  const thread = await client.createThread({ entryId: "gate" });
  const parent = await client.runOnThread(thread.id, { input: { order: 17 } });
  return {
    client,
    thread: thread.id,
    shown: parent.checkpoints[0]!.state.state as unknown as Held,
    /** What the store holds of a run, never what Studio shows of it. */
    stored: async (runId: string) => JSON.stringify(await devStore.runs.get(runId)),
    write: (values: unknown) =>
      client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${thread.id}/state`, {
        values,
      }),
  };
}

describe("a hidden value in an edit of the shared state", () => {
  it("stays what it was where it is sent back as it was shown", async () => {
    const gate = await open();
    expect(gate.shown.access).toEqual({
      region: "north",
      key: "[redacted]",
      hints: ["use [redacted]"],
    });
    const written = await gate.write({ access: { ...gate.shown.access, region: "south" } });
    const continued = await gate.client.continueRun(written.run.id);
    // Shown hidden, as before; held and handed on in full.
    expect(continued.output).toMatchObject({
      access: { region: "south", key: "[redacted]", hints: ["use [redacted]"] },
    });
    const stored = await gate.stored(written.run.id);
    expect(stored).toContain(`"region":"south","key":"${OPENS}"`);
    expect(stored).not.toContain("[redacted]");
  }, 20_000);

  it("goes with its entry of a list, and is refused where it is not clear which one it is", async () => {
    const gate = await open();
    const [mail, pay] = gate.shown.creds as [object, object];
    for (const [creds, place] of [
      [[{ ...pay, name: "sms" }], "creds.0.key"],
      [[pay], "creds.0.key"],
      [[{ ...mail, name: "pay" }, pay], "creds.0.key"],
      [[mail, pay, { name: "sms", key: "[redacted]" }], "creds.2.key"],
    ] as const)
      await expect(gate.write({ creds })).rejects.toMatchObject({
        status: 422,
        message: `${place} holds [redacted], and it is not clear which value it stands for. Type the value to use.`,
        details: { field: `values.${place}` },
      });
    const moved = await gate.write({ creds: [pay, mail] });
    const both = `[{"name":"pay","key":"${PAY}"},{"name":"mail","key":"${MAIL}"}]`;
    expect(await gate.stored(moved.run.id)).toContain(`"creds":${both}`);
    // A list in an object that is merged, beside a key that stays as it was.
    const merged = await gate.write({ more: { list: [pay, mail] } });
    expect(await gate.stored(merged.run.id)).toContain(`"more":{"list":${both},"other":1}`);
  }, 30_000);

  it("is stored nowhere else as the word", async () => {
    const gate = await open();
    const runs = (await gate.client.threadRuns(gate.thread)).runs.length;
    for (const [values, words] of [
      [{ access: { region: "[redacted]", key: "a new key" } }, "access.region holds [redacted]"],
      [{ access: { key: "my [redacted]" } }, "access.key holds [redacted]"],
      [{ access: { "[redacted]": 1 } }, "access has a name that holds [redacted]"],
      [{ seen: ["[redacted]"] }, "seen.0 holds [redacted]"],
      [{ note: "[redacted]" }, "note holds [redacted]"],
      [{ "[redacted]": "x" }, "values has a name that holds [redacted]"],
    ] as const)
      await expect(gate.write(values)).rejects.toMatchObject({
        status: 422,
        code: "invalid_request",
        message: expect.stringContaining(words),
      });
    expect((await gate.client.threadRuns(gate.thread)).runs).toHaveLength(runs);
  }, 30_000);

  it("is a text like any other where the state hides nothing", async () => {
    const gate = await open({ access: { region: "north" }, creds: [], more: {} });
    const written = await gate.write({ access: { region: "[redacted]" }, seen: ["[redacted]"] });
    expect(await gate.stored(written.run.id)).toContain('"region":"[redacted]"');
  }, 20_000);
});
