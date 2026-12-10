import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { agent, createOmega } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { expect, it } from "vitest";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import type { StudioProjectEntry } from "../project/types.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

it("lists the native agent's identity separately from the entry and leaves it out for a workflow entry", async () => {
  const scratch = fileURLToPath(new URL("../../.omega/", import.meta.url));
  await mkdir(scratch, { recursive: true });
  const dir = await mkdtemp(path.join(scratch, "run-list-agent-"));
  const model = functionModel({ id: "run-list-agent-fixture", respond: () => "Trip drafted" });
  const planner = agent({ id: "trip-planner-v2", name: "Trip Planner", model: model.id, instructions: "Plan trips.", memory: false });
  const app = createOmega({ providers: [model], agents: [planner] });
  const source = { module: "./planner.ts", export: "planner" };
  const body = loadChatAgentEntry(planner, { module: { app }, where: "./planner.ts#planner" });
  const entries: StudioProjectEntry[] = [
    { id: "trip-intake", label: "Travel form", kind: "agent", source, body },
    { id: "trip-workflow", label: "Travel workflow", kind: "workflow", source, body }
  ];
  const devStore = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  try {
    const server = await startStudioServer({ project: { name: "run-list-agent", root: dir, source: "manifest", secretValues: [], entries }, devStore });
    try {
      const client = new StudioClient({ baseUrl: server.url, token: server.token });
      const thread = await client.createThread({ entryId: "trip-intake" });
      const native = await client.sendChatMessage(thread.id, { message: "Draft a trip" });
      const workflow = await client.run({ entry: "trip-workflow", input: "Draft a trip", breakpoints: { before: ["final"] } });
      const { runs } = await client.listRuns();
      expect(runs.find(({ id }) => id === native.id)).toMatchObject({
        entryId: "trip-intake", agent: { id: "trip-planner-v2", name: "Trip Planner" }
      });
      const workflowRun = runs.find(({ id }) => id === workflow.id);
      expect(workflowRun).toMatchObject({ entryId: "trip-workflow" });
      expect(workflowRun).not.toHaveProperty("agent");
    } finally { await server.close(); }
  } finally {
    devStore.close();
    await rm(dir, { recursive: true, force: true });
  }
});
