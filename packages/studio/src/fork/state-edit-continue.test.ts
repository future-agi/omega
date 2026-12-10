// Real local HTTP routes and a file-backed dev store; deterministic, scripted function model, no provider calls.
// The request below has the shape the Edit state drawer sends: a checkpoint, the node it writes as, and values.
import { mkdtempSync, rmSync, mkdirSync } from "node:fs";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, type StudioCheckpoint, type StudioThreadStateUpdateResult } from "@omega/studio-protocol";
import { fileURLToPath } from "node:url";
import { loadStudioProject } from "../project/entry-loader.js";
import { discoverStudioProject } from "../project/manifest.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

const FIXTURE = fileURLToPath(new URL("../../fixtures/studio-fixture/", import.meta.url));

async function start() {
  const base = path.resolve(import.meta.dirname, "../../../../.omega/fork-state");
  mkdirSync(base, { recursive: true });
  const dir = mkdtempSync(path.join(base, "continue-"));
  cleanups.push(() => rmSync(dir, { recursive: true, force: true }));
  const { project } = await loadStudioProject(discoverStudioProject(FIXTURE));
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  const server = await startStudioServer({ project, devStore });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  return new StudioClient({ baseUrl: server.url, token: server.token });
}

describe("A state edit reaches the continued run", () => {
  it("uses the edited plain channel and holds the item added to the list, through the drawer's request", async () => {
    const client = await start();
    const thread = await client.createThread({ entryId: "state-edit" });
    const parent = await client.runOnThread(thread.id, { input: { topic: "x" } });
    expect(["succeeded"]).toContain(parent.status);
    // The newest writable checkpoint: the one after the last step that finished (the drawer's own default).
    const draftStep = parent.steps.find((step) => step.nodeId === "draft");
    const checkpoint: StudioCheckpoint | undefined = parent.checkpoints.filter((item) => item.superstep === draftStep?.superstep).at(-1);
    expect(checkpoint).toBeDefined();
    const written = await client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${encodeURIComponent(thread.id)}/state`, {
      checkpointId: checkpoint!.id, asNode: "draft", values: { title: "Edited title", notes: ["added by hand"] }
    });
    expect(written.run.checkpoints.at(-1)?.state.state).toMatchObject({ title: "Edited title" });
    expect((written.run.checkpoints.at(-1)?.state.state as { notes: string[] }).notes).toContain("added by hand");
    const continued = await client.continueRun(written.run.id);
    const final = continued.steps.find((step) => step.nodeId === "final");
    expect(final?.output).toMatchObject({ title: "Edited title" });
    expect((final?.output as { notes: string[] }).notes).toEqual(["Seed note.", "added by hand"]);
  }, 30_000);
});
