// A channel run that waited for a deployment stop records when it was held (`channelHeldByStop`). Studio shows that key
// in the run view only when omega serve's own channel client started the run (the trusted run header, which the front
// strips from every outside request); from any other caller the key is dropped, so a run view says it waited only when
// the serve recorded it.
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, afterEach, describe, expect, it } from "vitest";
import type { AgentWorkflow } from "@omega/core";
import { withStudioToken, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import type { StudioProject } from "../project/types.js";

const TOKEN = "studio_unit_test_token_00000000000000000000";
const HEADER = "x-omega-run-body-limit";
const DECISION = { "x-omega-preset-decision": JSON.stringify([{ id: null, readable: true }]) };
const echo: AgentWorkflow = {
  id: "echo", name: "Echo", entryNodeIds: ["input"], outputNodeId: "final",
  nodes: [{ id: "input", kind: "input" }, { id: "final", kind: "output" }], edges: [{ id: "input-final", source: "input", target: "final" }]
};
const ROOT = mkdtempSync(path.join(tmpdir(), "studio-channel-held-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const project: StudioProject = {
  name: "channel-held", root: ROOT, source: "manifest", secretValues: [],
  entries: [{ id: "echo", kind: "workflow", label: "Echo", source: { module: "./echo.ts", export: "workflow" },
    inputSchema: { type: "object" }, body: { workflow: echo, agents: [], tools: [], fixture: { workflow: echo } } }]
};
const servers: StudioServerHandle[] = [];
const stores: StudioDevStore[] = [];
afterEach(async () => {
  try { await Promise.all(servers.splice(0).map((server) => server.close())); } finally { for (const store of stores.splice(0)) store.close(); }
});
async function start(options: Record<string, unknown>): Promise<StudioServerHandle> {
  const devStore = await StudioDevStore.open({ location: path.join(mkdtempSync(path.join(ROOT, "store-")), "runs.sqlite") });
  stores.push(devStore);
  const server = await startStudioServer({ token: TOKEN, project, devStore, ...options } as Parameters<typeof startStudioServer>[0]);
  servers.push(server);
  return server;
}

const held = { admittedAt: "2026-11-29T12:03:00.000Z", heldAt: "2026-11-29T12:03:01.000Z", releasedAt: "2026-11-29T12:07:04.000Z" };
const delivery = { slackRetry: 1, duplicatesDropped: 2 };
const body = JSON.stringify({ entry: "echo", input: { text: "Queue the final recap" }, metadata: { channelInboxAdmission: "a".repeat(64), channelHeldByStop: held, channelDelivery: delivery } });

async function runView(server: StudioServerHandle, headers: Record<string, string>): Promise<StudioRunView> {
  const created = await globalThis.fetch(`${server.url}/studio/v1/runs`, withStudioToken(TOKEN, {
    method: "POST", headers: { "content-type": "application/json", ...DECISION, ...headers }, body }));
  expect(created.status).toBeLessThan(300);
  const { id } = await created.json() as { id: string };
  await globalThis.fetch(`${server.url}/studio/v1/runs/${id}/join`, withStudioToken(TOKEN));
  const read = await globalThis.fetch(`${server.url}/studio/v1/runs/${id}`, withStudioToken(TOKEN));
  expect(read.status).toBe(200);
  return await read.json() as StudioRunView;
}

describe("channel held-by-stop run metadata", () => {
  it("shows when the run was held in the run view of a run the serve's channel client started", async () => {
    const server = await start({ identity: { mode: "serve" }, trustedRunBodyBytes: 16 * 1024 * 1024 });
    const view = await runView(server, { [HEADER]: "1" });
    expect(view.metadata).toEqual({ channelHeldByStop: held, channelDelivery: delivery });
  });

  it("drops it from any other caller, so the run view says nothing about a stop", async () => {
    const server = await start({ identity: { mode: "serve" }, trustedRunBodyBytes: 16 * 1024 * 1024 });
    const other = (await runView(server, {})).metadata;
    expect(other?.channelHeldByStop).toBeUndefined(); expect(other?.channelDelivery).toBeUndefined();
    // Outside omega serve the header is not the serve's: the key is dropped there too.
    const dev = await start({});
    const outside = (await runView(dev, { [HEADER]: "1" })).metadata;
    expect(outside?.channelHeldByStop).toBeUndefined(); expect(outside?.channelDelivery).toBeUndefined();
  });
});
