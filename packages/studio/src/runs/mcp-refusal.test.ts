// A request cannot add MCP servers: every Studio route whose body becomes run input answers 400 `mcp_servers_not_allowed`
// before anything starts. Real HTTP, runner and SQLite; function-model fixtures only.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, describe, expect, it } from "vitest";
import { StudioClient, type StudioReceiptList, type StudioRunView, type StudioThread, withStudioToken } from "@omega/studio-protocol";
import { w5Project } from "../../e2e/run-protocol-project.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const SCRATCH = fileURLToPath(new URL("../../.omega/", import.meta.url));
const cleanups: Array<() => Promise<void> | void> = [];
afterEach(async () => { for (const close of cleanups.splice(0).reverse()) await close(); });

const SENTENCE = "A request cannot add MCP servers.";
const CARRIERS: Record<string, unknown> = {
  mcpServers: { mcpServers: [{ label: "x", url: "https://mcp.example.test/sse" }] },
  mcpApproval: { mcpApproval: true },
  toolEntry: { tools: [{ type: "mcp", server_label: "x", server_url: "https://mcp.example.test/sse" }] },
  snake: { mcp_servers: [] }
};

async function serve() {
  await mkdir(SCRATCH, { recursive: true });
  const dir = await mkdtemp(path.join(SCRATCH, "mcp-refusal-"));
  cleanups.push(() => rm(dir, { recursive: true, force: true }));
  const store = await StudioDevStore.open({ location: path.join(dir, "studio.sqlite") });
  cleanups.push(() => store.close());
  const { project, gate } = w5Project(dir);
  const server = await startStudioServer({ project, devStore: store });
  cleanups.push(async () => { gate.open(); await server.close(); });
  const api = new StudioClient({ baseUrl: server.url, token: server.token });
  const call = (method: string, route: string, body: unknown) => fetch(server.url + route, withStudioToken(server.token, {
    method, headers: { "content-type": "application/json" }, body: JSON.stringify(body), signal: AbortSignal.timeout(15_000)
  }));
  const receipts = async () => (await api.send<StudioReceiptList>("GET", "/studio/v1/receipts")).receipts.length;
  return { api, call, receipts };
}

describe("Studio refuses run input that carries MCP servers", { timeout: 60_000 }, () => {
  it("refuses at every route that takes run input, before anything starts", async () => {
    const f = await serve();
    const thread = await f.api.send<StudioThread>("POST", "/studio/v1/threads", { entryId: "nested" });
    const run = await f.api.send<StudioRunView>("POST", `/studio/v1/threads/${thread.id}/runs`, { input: { note: "first" } });
    const before = await f.receipts();
    const routes: readonly [string, string, (c: unknown) => unknown][] = [
      ["POST", "/studio/v1/runs", (c) => ({ entry: "nested", input: { c } })],
      ["POST", "/studio/v1/runs", (c) => ({ entry: "nested", input: "x", metadata: { c } })],
      ["POST", "/studio/v1/runs/stream", (c) => ({ entry: "nested", input: { c } })],
      ["POST", "/studio/v1/runs/batch", (c) => ({ runs: [{ entry: "nested", input: { c } }] })],
      ["POST", `/studio/v1/threads/${thread.id}/runs`, (c) => ({ input: { c } })],
      ["POST", `/studio/v1/runs/${run.id}/resume`, (c) => ({ checkpointId: "cp", input: { c } })],
      ["POST", `/studio/v1/runs/${run.id}/continue`, (c) => ({ checkpointId: "cp", answer: { interruptId: "i", value: { c } } })],
      ["POST", `/studio/v1/runs/${run.id}/fork`, (c) => ({ checkpointId: "cp", patch: { c } })],
      ["POST", `/studio/v1/threads/${thread.id}/state`, (c) => ({ values: { c } })],
      ["POST", "/studio/v1/interrupts/nope/resolve", (c) => ({ decision: "approve", update: { c } })],
      ["POST", "/studio/v1/interrupts/resolve", (c) => ({ resolutions: [{ interruptId: "i", decision: "approve", update: { c } }] })]
    ];
    const failures: string[] = [];
    for (const [method, route, build] of routes) {
      for (const [name, carrier] of Object.entries(CARRIERS)) {
        const response = await f.call(method, route, build(carrier));
        const body = await response.json().catch(() => undefined) as { error?: { code?: string; message?: string } } | undefined;
        if (response.status !== 400 || body?.error?.code !== "mcp_servers_not_allowed" || body.error.message !== SENTENCE) {
          failures.push(`${method} ${route} ${name}: ${response.status} ${JSON.stringify(body)}`);
        }
      }
    }
    expect(failures).toEqual([]);
    expect(await f.receipts()).toBe(before);
  });
});
