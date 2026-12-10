import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { StudioClient, withStudioToken, type StudioContentLane, type StudioInterrupt, type StudioReceiptList, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";

const INSTRUCTION = "fi-sec-842-reviewer-instruction-6cd309";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function setup(contentLane: StudioContentLane) {
  const root = await mkdtemp(join(tmpdir(), "omega-studio-tool-respond-content-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const traceFile = join(root, "trace.json");
  await writeFile(join(root, "omega.studio.json"), JSON.stringify({ name: "review", entries: [
    { id: "desk", kind: "agent", module: "./agent.mjs", export: "desk" }
  ] }));
  await mkdir(join(root, "node_modules/@omega"), { recursive: true });
  const core = await realpath(fileURLToPath(new URL("../../../core", import.meta.url)));
  await symlink(core, join(root, "node_modules/@omega/core"), "dir");
  await writeFile(join(root, "agent.mjs"), `
    import { agent, createOmega, FileTraceSink, tool } from "@omega/core";
    import { functionModel } from "@omega/core/testing";
    import { writeFileSync } from "node:fs";
    const provider = functionModel({ id: "review-model", stream: true, respond: ({ messages }) => {
      const result = messages.findLast((message) => message.role === "tool");
      if (result === undefined) return { content: "", toolCalls: [{ id: "refund-1", name: "refund", arguments: { amount: 25 } }] };
      // Record the next model's input independently of its served output.
      writeFileSync(new URL("./model-tool-input.json", import.meta.url), JSON.stringify(result));
      return "Reviewer said: " + result.content;
    } });
    const refund = tool({ name: "refund", description: "Refund an order", inputSchema: { amount: "number" },
      annotations: { approval: { mode: "always" } }, execute() { throw new Error("The declined call ran"); } });
    export const desk = agent({ id: "desk", name: "Desk", instructions: "Handle refund requests", model: provider.id, tools: [refund], memory: false });
    export function app(studio) {
      return createOmega({ agents: [desk], providers: [provider], trace: new FileTraceSink(${JSON.stringify(traceFile)}), autoTracing: false, ...studio });
    }
  `);
  // The worker uses its defaults, as it does in serve mode. The server selects the run's lane.
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve",
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] }, env: { HOME: root, TMPDIR: root, LANG: "C" } });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError).toBeUndefined();
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore, contentLane, identity: { mode: "serve", deployment: null, authHandlers: false } });
  cleanups.push(() => server.close());
  const client = new StudioClient({
    baseUrl: server.url, token: server.token,
    fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set("x-omega-preset-decision", JSON.stringify([{ id: null, readable: true }])); return fetch(input, { ...init, headers }); }
  });
  const request = async (route: string, body?: unknown) => {
    const res = await fetch(`${server.url}/studio/v1${route}`, withStudioToken(server.token, {
      signal: AbortSignal.timeout(10_000),
      ...(body === undefined ? {} : { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) })
    }));
    const bytes = await res.text();
    expect(res.status, `${route}: ${bytes}`).toBe(200);
    return bytes;
  };
  return { client, request, traceFile, modelInputFile: join(root, "model-tool-input.json") };
}

it.each(["off", "local"] as const)("applies Studio's %s content lane to a tool approval instruction across trace, receipts and SSE", async (lane) => {
  const { client, request, traceFile, modelInputFile } = await setup(lane);
  const thread = await client.createThread({ entryId: "desk" });
  const { id: runId } = await client.sendChatMessage(thread.id, { message: "Refund the order." }, { background: true });
  let interrupt: StudioInterrupt | undefined;
  await expect.poll(async () => {
    const { interrupts } = JSON.parse(await request(`/interrupts?runId=${runId}`)) as { interrupts: StudioInterrupt[] };
    interrupt = interrupts.find(({ kind }) => kind === "tool");
    return interrupt?.decisions;
  }, { timeout: 10_000 }).toContain("respond");

  const runPath = `/runs/${runId}`;
  const live: string[] = [];
  const stream = client.streamRun(runId, { lastEventId: "0", onFrame: (frame) => live.push(frame.data) });
  try {
    await expect.poll(() => live.some((data) => JSON.parse(data).kind === "studio.replayed"), { timeout: 10_000 }).toBe(true);
    const { run } = JSON.parse(await request(`/interrupts/${interrupt!.id}/resolve`, { decision: "respond", response: INSTRUCTION })) as { run: StudioRunView };
    expect(run.status).toBe("succeeded");
    await stream.done;
    expect(live.some((data) => JSON.parse(data).kind === "workflow.finished")).toBe(true);
  } finally { stream.close(); }

  const sentToModel = JSON.parse(await readFile(modelInputFile, "utf8"));
  expect(sentToModel).toMatchObject({ role: "tool", toolCallId: "refund-1" });
  expect(JSON.parse(sentToModel.content)).toMatchObject({ approval: "responded", response: INSTRUCTION });

  const traceTree = await request(`${runPath}/trace-tree`);
  const exported = await readFile(traceFile, "utf8");
  expect(JSON.parse(exported)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "agent.message.sent" })]));
  const receiptBytes = await request(`/receipts?runId=${runId}`);
  const { receipts } = JSON.parse(receiptBytes) as StudioReceiptList;
  const receipt = receipts.find((row) => row.action === "interrupt.resolve");
  expect(receipt?.detail).toMatchObject({ decision: "respond" });
  const replayed = await request(`${runPath}/stream`);
  expect(replayed).toContain("event: workflow.finished");

  const surfaces = { "GET /trace-tree": traceTree, "trace.json": exported, "GET /receipts": receiptBytes, "live SSE": live.join("\n"), "replayed SSE": replayed };
  const copies = (value: string) => value.split(INSTRUCTION).length - 1;
  if (lane === "off") {
    for (const [surface, bytes] of Object.entries(surfaces)) expect.soft(copies(bytes), surface).toBe(0);
    for (const row of receipts) expect.soft(copies(JSON.stringify(row.detail.response ?? null)), `receipt ${row.action} detail.response`).toBe(0);
  } else {
    for (const [surface, bytes] of Object.entries(surfaces)) expect.soft(copies(bytes), surface).toBeGreaterThan(0);
    expect(receipt?.detail.response).toBe(INSTRUCTION);
  }
}, 40_000);
