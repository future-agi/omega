import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { expect, it } from "vitest";
import { getRunBreakpoints, listInterrupts, setRunBreakpoints, StudioClient } from "@omega/studio-protocol/client";
import { app, deep, workflow } from "../../fixtures/studio-fixture/entries/nested.js";
import { startStudioServer, type StudioWorkflowFixture } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

async function withServer<T>(location: string, fixture: StudioWorkflowFixture, visit: (client: StudioClient) => Promise<T>): Promise<T> {
  const devStore = await StudioDevStore.open({ location });
  try {
    const server = await startStudioServer({ fixture, devStore });
    try { return await visit(new StudioClient({ baseUrl: server.url, token: server.token })); }
    finally { await server.close(); }
  } finally { devStore.close(); }
}

it("sets child breakpoints on the saved graph and continues the paused parent run", async () => {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-studio-child-breakpoint-"));
  const location = path.join(dir, "studio.sqlite");
  const original = { workflow: workflow.workflow, app, definition: workflow };
  try {
    const parked = await withServer(location, original, (client) => client.run({ input: "go", breakpoints: { before: ["research"] } }));
    expect(parked.status).toBe("paused");
    const runId = parked.id;
    const child = "research:echo";
    const breakpoints = { before: [child], after: [] };

    // The currently loaded graph has no research step. Only the saved graph can validate these replacements.
    await withServer(location, { workflow: deep.workflow, app, definition: deep }, async (client) => {
      // A grandchild the saved graph declares is a pause point too; an undeclared one at either depth is refused.
      const grandchild = { before: ["research:deep:note"], after: ["research:deep:note"] };
      expect(await setRunBreakpoints(client, runId, grandchild)).toMatchObject({ runId, breakpoints: grandchild });
      expect(await setRunBreakpoints(client, runId, breakpoints)).toMatchObject({ runId, breakpoints });
      for (const [request, code, nodeId] of [
        [{ before: ["research:missing"] }, "breakpoint_unknown_node", "research:missing"],
        [{ before: ["research:deep:missing"] }, "breakpoint_unknown_node", "research:deep:missing"]
      ] as const) {
        await expect(setRunBreakpoints(client, runId, request)).rejects.toMatchObject({ status: 422, code, details: { nodeId } });
      }
      expect(await getRunBreakpoints(client, runId)).toMatchObject({ runId, breakpoints });
    });

    await withServer(location, original, async (client) => {
      const paused = await client.continueRun(runId);
      expect(paused).toMatchObject({ id: runId, status: "paused", lastCheckpointId: expect.any(String), pause: { before: [child] } });
      const checkpointId = paused.lastCheckpointId!;
      expect((await listInterrupts(client, { runId })).interrupts).toMatchObject([
        { runId, kind: "breakpoint", nodeId: child, checkpointId, decisions: ["continue"] }
      ]);
      expect(await client.continueRun(runId, { checkpointId })).toMatchObject({ id: runId, status: "succeeded" });
      expect(await client.getRun(runId)).toMatchObject({ id: runId, status: "succeeded", metadata: { resumedFromCheckpointId: checkpointId } });
    });
  } finally { await rm(dir, { recursive: true, force: true }); }
});
