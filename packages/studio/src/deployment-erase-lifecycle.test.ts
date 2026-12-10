// The erase's bridge lifecycle step (review fixes): a failed stop still lifts the start refusal; the refusal is counted so one
// erase finishing cannot lift another's; bridge children in this process are stopped even when a worker is attached.
import { mkdirSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import { allowBridgeStarts, startBridgeProcess, stopAllBridgeProcesses } from "@omega/studio-adapter-bridge";
import { eraseDeploymentData } from "./routes/deployment-erase.js";
import type { StudioRouteContext } from "./routes/route.js";

const roots: string[] = [];
afterEach(async () => { allowBridgeStarts(); allowBridgeStarts(); await stopAllBridgeProcesses(); for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true }); });
function fixture(dev: { bridgeLifecycle: (action: "stop" | "allow") => Promise<number> } | undefined) {
  const root = mkdtempSync(path.join(tmpdir(), "erase-lifecycle-")); roots.push(root);
  const agent = path.join(root, "agent"); mkdirSync(agent);
  const context = {
    params: { deploymentId: "dep-a" },
    state: {
      identity: { mode: "serve", deployment: { name: "dep-a", revision: 1 } }, project: { root }, dev,
      controls: { deploymentStop: { state: () => ({ stopped: { at: "x", by: "t", cancelInFlight: false } }), stop: async () => undefined } },
      devStore: { threads: { list: () => [] } }
    }
  } as unknown as StudioRouteContext;
  const start = (name: string) => startBridgeProcess({ command: { argv: [process.execPath, "-e", "setInterval(()=>{},1000)"], cwd: agent, env: [] }, root, dataDir: path.join(root, name), environment: {}, output: () => undefined });
  return { context, start };
}

describe("erase bridge lifecycle", () => {
  it("ERASE-LIFECYCLE-FAILED-STOP-LIFTS-THE-REFUSAL: a worker stop that throws answers erase_incomplete and still sends allow, so starts work again", async () => {
    const calls: string[] = [];
    const { context, start } = fixture({ bridgeLifecycle: async (action) => { calls.push(action); if (action === "stop") throw new Error("ipc down"); return 0; } });
    await expect(eraseDeploymentData(context)).rejects.toMatchObject({ code: "erase_incomplete", details: { store: "bridge_postgres" } });
    expect(calls).toEqual(["stop", "allow"]);
    const started = await start("after");
    expect(started.exit()).toBeUndefined();
  });

  it("ERASE-LIFECYCLE-STOPS-IN-PROCESS-CHILDREN-EVEN-WITH-A-WORKER: a child started here is stopped when a worker is attached too", async () => {
    const calls: string[] = [];
    const { context, start } = fixture({ bridgeLifecycle: async (action) => { calls.push(action); return 0; } });
    const child = await start("here");
    await eraseDeploymentData(context);
    expect(calls).toEqual(["stop", "allow"]);
    expect(child.exit()).toBeDefined();
  });

  it("ERASE-LIFECYCLE-REFUSAL-IS-COUNTED: one erase finishing does not lift the refusal of another still running", async () => {
    const { start } = fixture(undefined);
    await stopAllBridgeProcesses({ refuseStarts: true });
    await stopAllBridgeProcesses({ refuseStarts: true });
    allowBridgeStarts();
    await expect(start("still-refused")).rejects.toThrow(/refused/);
    allowBridgeStarts();
    expect((await start("allowed")).exit()).toBeUndefined();
  });
});
