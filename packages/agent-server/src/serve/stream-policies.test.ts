// Stream modes and run policies through `omega serve`'s front server (the real agent server and worker, the
// serve-runtime fixture, function model and no-model tools): each mode a run is streamed in arrives as its own
// SSE event, through the front server, resumable by seq; durability `exit` keeps a run whole; `onDisconnect:
// cancel` cancels a waiting run whose client goes away; cancel `action=rollback` deletes a run and leaves a
// tombstone. Studio's own suites check each mode's content and subgraph namespaces in depth (packages/studio).
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { STUDIO_STREAM_MODES, type StudioModeFrame } from "@omega/studio-protocol";
import { StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { startAgentServer, type AgentServerHandle } from "./agent-server.js";
import { mintServeToken } from "./token.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-runtime", import.meta.url));
let dir: string;
let handle: AgentServerHandle;
let token: string;
let client: StudioClient;

beforeAll(async () => {
  dir = await mkdtemp(path.join(tmpdir(), "omega-serve-streams-"));
  token = mintServeToken();
  handle = await startAgentServer({ projectPath: FIXTURE, port: 0, token, storePath: path.join(dir, "serve.sqlite"), env: { ...process.env, SERVE_DOUBLE_TEXTING_HOLD_MS: "600" } });
  client = new StudioClient({ baseUrl: handle.url, token });
});
afterAll(async () => { await handle?.close(); await rm(dir, { recursive: true, force: true }); });

async function until<T>(read: () => Promise<T>, done: (value: T) => boolean, label: string, ms = 15_000): Promise<T> {
  const deadline = Date.now() + ms;
  for (;;) {
    const value = await read();
    if (done(value)) return value;
    if (Date.now() > deadline) throw new Error(`timed out waiting for ${label}`);
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
}

describe("stream modes and run policies through the front server", { timeout: 60_000 }, () => {
  it("streams a run in every mode at once: each frame's event is its mode, with the run, the seq and a namespace", async () => {
    const run = await client.run({ entry: "assistant", input: "modes" });
    const frames: Array<{ event: string; id: string | undefined; data: StudioModeFrame }> = [];
    await client.streamRunModes(run.id, STUDIO_STREAM_MODES, {
      onFrame: (frame) => { if (frame.event !== "studio.replayed" && frame.event !== "studio.end") frames.push({ event: frame.event, id: frame.id, data: JSON.parse(frame.data) as StudioModeFrame }); }
    }).done;
    const seen = new Set(frames.map((frame) => frame.event));
    for (const mode of ["values", "updates", "messages", "debug", "events", "tasks", "checkpoints"] as const) expect(seen.has(mode), mode).toBe(true);
    for (const frame of frames) {
      expect(frame.data).toMatchObject({ mode: frame.event, runId: run.id });
      expect(Number.isInteger(frame.data.seq)).toBe(true);
      expect(frame.data.ns === null || Array.isArray(frame.data.ns)).toBe(true);
    }
    expect(frames.filter((frame) => frame.event === "updates").map((frame) => Object.keys(frame.data.data as object))).toContainEqual(["answer"]);
    // Resumable: after the last id, nothing is sent again.
    const lastId = frames.filter((frame) => frame.id !== undefined).at(-1)!.id!;
    const again: string[] = [];
    await client.streamRunModes(run.id, ["values"], { lastEventId: lastId, onFrame: (frame) => again.push(frame.event) }).done;
    expect(again.filter((event) => event === "values")).toEqual([]);
  });

  it("a bad streamMode is 400 naming it, through the front server", async () => {
    const run = await client.run({ entry: "assistant", input: "bad" });
    const response = await fetch(`${handle.url}/studio/v1/runs/${run.id}/stream?streamMode=values,telepathy`, { headers: { authorization: `Bearer ${token}` } });
    expect(response.status).toBe(400);
    expect(JSON.stringify(await response.json())).toContain("telepathy");
  });

  it("durability exit keeps the whole run and says so in its policy", async () => {
    const run = await client.run({ entry: "hold", input: "exit", durability: "exit" });
    expect(run.status).toBe("succeeded");
    expect(run.policy).toMatchObject({ durability: "exit" });
    expect((await client.getRun(run.id)).steps.length).toBeGreaterThan(0);
  });

  it("onDisconnect cancel: a run whose waiting client goes away is cancelled", async () => {
    const controller = new AbortController();
    const waiting = fetch(`${handle.url}/studio/v1/runs`, {
      method: "POST", signal: controller.signal, headers: { authorization: `Bearer ${token}`, "content-type": "application/json" },
      body: JSON.stringify({ entry: "hold", input: "leave", onDisconnect: "cancel" })
    }).catch(() => undefined);
    const running = await until(() => client.listRuns(), (list) => list.runs.some((item) => item.status === "running" && item.entryId === "hold"), "the run");
    const runId = running.runs.find((item) => item.status === "running" && item.entryId === "hold")!.id;
    controller.abort();
    await waiting;
    const ended = await until(() => client.getRun(runId), (view) => view.status !== "running", "the cancel");
    expect(ended.status).toBe("cancelled");
    expect(ended.policy).toMatchObject({ onDisconnect: "cancel" });
  });

  it("cancel action=rollback deletes the run and leaves a tombstone (404 with rolledBack)", async () => {
    const started = await client.run({ entry: "hold", input: "undo" }, { background: true });
    await client.cancel(started.id, "rollback");
    let gone: StudioClientError | undefined;
    try { await client.getRun(started.id); } catch (error) { gone = error as StudioClientError; }
    expect([gone?.status, gone?.details?.rolledBack]).toEqual([404, true]);
  });
});
