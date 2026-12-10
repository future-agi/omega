// A run's reasoning effort (`reasoningEffort` on a run or chat request) reaches the agent run as its
// modelSettings.reasoningEffort: the model request carries it, the run's metadata keeps it, a rerun keeps it, and a
// value other than low, medium or high is refused before a run exists.

import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import type * as core from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));
const ALTERNATIVE = "registered:effort-probe";
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => {
  for (const cleanup of cleanups.splice(0).reverse()) await cleanup();
});

async function serve() {
  const dir = await mkdtemp(path.join(tmpdir(), "studio-run-effort-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const { project, modules } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const app = modules.get("support")!.app as core.OmegaApp;
  const efforts: Array<string | undefined> = [];
  const probe = functionModel({
    id: ALTERNATIVE, stream: true,
    respond: (request) => { efforts.push((request as { reasoningEffort?: string }).reasoningEffort); return { content: "Probe reply" }; }
  });
  app.runtime.providers.register(probe);
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const token = "studio_run_effort_test_00000000000000000000";
  const server = await startStudioServer({ project, devStore: store, token });
  cleanups.push(() => store.close(), () => server.close());
  return { api: new StudioClient({ baseUrl: server.url, token }), store, efforts };
}

/** The answer, or the refusal's status, code, message and details: an assertion then says which it was. */
async function outcome<T>(promise: Promise<T>): Promise<T | { refused: { status?: number; code?: string; message: string; details?: unknown } }> {
  return promise.then((value) => value, (error: { status?: number; code?: string; message: string; details?: unknown }) => ({
    refused: { status: error.status, code: error.code, message: error.message, details: error.details }
  }));
}

describe("Studio run reasoning effort", { timeout: 30_000 }, () => {
  it("a run's reasoningEffort reaches the model request and the run's metadata", async () => {
    const { api, store, efforts } = await serve();
    const request: Record<string, unknown> = { entry: "support", input: "hello", model: ALTERNATIVE, reasoningEffort: "high" };
    const run = await outcome(api.run(request as never));
    expect(run).toMatchObject({ status: "succeeded", output: "Probe reply" });
    expect(efforts).toEqual(["high"]);
    expect(store.index.get((run as { id: string }).id)?.input.metadata?.studioReasoningEffort).toBe("high");
  });

  it("a run without reasoningEffort sends none", async () => {
    const { api, efforts } = await serve();
    const run = await outcome(api.run({ entry: "support", input: "hello", model: ALTERNATIVE }));
    expect(run).toMatchObject({ status: "succeeded" });
    expect(efforts).toEqual([undefined]);
  });

  it("a thread run takes it too, and a rerun keeps it", async () => {
    const { api, efforts } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    const request: Record<string, unknown> = { input: "hello", model: ALTERNATIVE, reasoningEffort: "low" };
    const first = await outcome(api.runOnThread(thread.id, request as never));
    expect(first).toMatchObject({ status: "succeeded" });
    const again = await outcome(api.rerun((first as { id: string }).id));
    expect(again).toMatchObject({ status: "succeeded" });
    expect(efforts).toEqual(["low", "low"]);
  });

  it("chat send, edit and retry forward the effort", async () => {
    const { api, store, efforts } = await serve();
    const thread = await api.createThread({ entryId: "support" });
    const request: Record<string, unknown> = { message: "hello", model: ALTERNATIVE, reasoningEffort: "medium" };
    const sent = await outcome(api.sendChatMessage(thread.id, request as never));
    expect(sent).toMatchObject({ output: "Probe reply" });
    const input = store.index.get((sent as { id: string }).id)!.input.input as { chat: { turn: string } };
    const edited = await outcome(api.editChatMessage(thread.id, input.chat.turn, request as never));
    expect(edited).toMatchObject({ output: "Probe reply" });
    const retried = await outcome(api.retryChatReply(thread.id, (edited as { id: string }).id, {}, { model: ALTERNATIVE, reasoningEffort: "high" } as never));
    expect(retried).toMatchObject({ output: "Probe reply" });
    expect(efforts).toEqual(["medium", "medium", "high"]);
  });

  it("an effort other than low, medium or high is refused as invalid_run before a run exists", async () => {
    const { api, efforts } = await serve();
    for (const reasoningEffort of ["max", "", "HIGH", 3, null]) {
      const request: Record<string, unknown> = { entry: "support", input: "hello", model: ALTERNATIVE, reasoningEffort };
      const answer = await outcome(api.run(request as never));
      expect(answer).toMatchObject({ refused: { status: 400, code: "invalid_run", message: "reasoningEffort must be low, medium or high" } });
    }
    expect((await api.listRuns()).runs).toHaveLength(0);
    expect(efforts).toEqual([]);
  });

  it("client metadata cannot set the server's effort key", async () => {
    const { api, efforts } = await serve();
    const answer = await outcome(api.run({ entry: "support", input: "hello", model: ALTERNATIVE, metadata: { studioReasoningEffort: "high" } }));
    expect(answer).toMatchObject({ refused: { status: 400, code: "invalid_run" } });
    expect(efforts).toEqual([]);
  });
});
