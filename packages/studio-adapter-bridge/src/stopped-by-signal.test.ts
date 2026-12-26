// A signal to the whole process group (Ctrl+C, systemd) stops the agent's process while the server still gives its runs time. The run
// was cut off then: it did not fail. It ends when the server lets go of it, and until then it says nothing.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import {
  BridgeClient,
  type BridgeDescribedEntry,
  BridgeThreadStore,
  bridgeDataRoot,
  bridgeEntryKind,
} from "./index.js";

const stop = vi.hoisted(() => ({ came: false }));
vi.mock("./process.js", async (original) => ({
  ...(await original<typeof import("./process.js")>()),
  stoppedBySignal: () => stop.came,
}));

const ENTRY: BridgeDescribedEntry = {
  id: "graph",
  label: "Graph",
  framework: "langgraph",
  state: "native",
  streams: ["update"],
  interrupts: true,
  requiredEnv: [],
};
let root: string;
beforeEach(() => {
  root = mkdtempSync(path.join(tmpdir(), "bridge-stopped-"));
  stop.came = false;
});
afterEach(() => rmSync(root, { recursive: true, force: true }));

/** A run whose agent sends `last` and is gone: its stream ends without the run's result. */
function run(last: string, signal: AbortSignal) {
  const client = new BridgeClient(
    { port: 1, token: "scripted-token" },
    async () => new Response(last, { headers: { "content-type": "text/event-stream" } }),
  );
  const threads = new BridgeThreadStore(bridgeDataRoot(root, {}), ENTRY.id);
  const body = bridgeEntryKind.load({
    omegaBridgeEntry: true,
    entry: ENTRY,
    client,
    threads,
    hidden: [],
    lastLine: () => "",
  });
  const kinds: string[] = [];
  const ended = body.fixture.app.runWorkflow(body.workflow, { said: [] }, {
    signal,
    onEvent: (event: { kind: string }) => {
      kinds.push(event.kind);
    },
  } as never);
  return { ended, kinds };
}
const UPDATE = `event: update\ndata: ${JSON.stringify({ node: "work", data: { event: "graph_update" } })}\n\n`;

it("a run that a stop signal cut off ends only when the server lets go of it", async () => {
  for (const last of [UPDATE, `${UPDATE}event: cancelled\ndata: {}\n\n`]) {
    stop.came = true;
    const server = new AbortController();
    const { ended, kinds } = run(last, server.signal);
    let over = false;
    void ended.then(() => {
      over = true;
    });
    await new Promise((resolve) => setTimeout(resolve, 100));
    expect([over, kinds.includes("workflow.step.failed")]).toEqual([false, false]);
    server.abort();
    expect(await ended).toMatchObject({ output: { error: "The run was cancelled." } });
  }
});

it("without such a signal a run whose agent is gone has failed, as before", async () => {
  const { ended } = run(UPDATE, new AbortController().signal);
  expect(await ended).toMatchObject({
    status: "failed",
    output: { error: "The agent's process ended the run without a final frame." },
  });
});
