// A channel run records who sent the message (`channelStartedBy`). The run's Started by stamp names that user only when
// omega serve's own channel client started the run (the trusted run header); from any other caller the key is dropped,
// so an API caller cannot claim to be a Slack user. The admission stamp alone is not caller metadata.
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
const ROOT = mkdtempSync(path.join(tmpdir(), "studio-channel-who-"));
afterAll(() => rmSync(ROOT, { recursive: true, force: true }));
const project: StudioProject = {
  name: "channel-who", root: ROOT, source: "manifest", secretValues: [],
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

const sent = (extra: Record<string, unknown>) => JSON.stringify({ entry: "echo", input: { text: "Queue the final recap" },
  metadata: { channelInboxAdmission: "a".repeat(64), ...extra } });
const who = { channel: "Slack", userId: "ULOOPADA" };

async function runView(server: StudioServerHandle, headers: Record<string, string>, body: string): Promise<StudioRunView> {
  const created = await globalThis.fetch(`${server.url}/studio/v1/runs`, withStudioToken(TOKEN, {
    method: "POST", headers: { "content-type": "application/json", ...DECISION, ...headers }, body }));
  expect(created.status).toBeLessThan(300);
  const { id } = await created.json() as { id: string };
  await globalThis.fetch(`${server.url}/studio/v1/runs/${id}/join`, withStudioToken(TOKEN));
  const read = await globalThis.fetch(`${server.url}/studio/v1/runs/${id}`, withStudioToken(TOKEN));
  expect(read.status).toBe(200);
  return await read.json() as StudioRunView;
}

describe("channel run starter", () => {
  it("names the channel user on a run the serve's channel client started, with no caller metadata line", async () => {
    const server = await start({ identity: { mode: "serve" }, trustedRunBodyBytes: 16 * 1024 * 1024 });
    const view = await runView(server, { [HEADER]: "1" }, sent({ channelStartedBy: who }));
    expect(view.startedBy).toEqual({ kind: "api", channel: "Slack", name: "ULOOPADA" });
    expect(view.startedBy?.hasMetadata).toBeUndefined();
  });

  it("does not let any other caller claim a channel user", async () => {
    const server = await start({ identity: { mode: "serve" }, trustedRunBodyBytes: 16 * 1024 * 1024 });
    const view = await runView(server, {}, sent({ channelStartedBy: who }));
    expect(view.startedBy?.channel).toBeUndefined();
    expect(view.startedBy?.name).not.toBe("ULOOPADA");
    expect(view.metadata?.channelStartedBy).toBeUndefined();
  });
});
