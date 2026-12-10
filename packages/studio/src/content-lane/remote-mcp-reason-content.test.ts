import { mkdir, mkdtemp, readFile, realpath, rm, symlink, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, expect, it } from "vitest";
import { StudioClient, withStudioToken, type StudioInterruptList, type StudioReceiptList, type StudioRunView } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { StudioWorkerHost } from "../worker/host.js";

const SUBMITTED = 'Hold the "winter" invoice.\r\n\tReviewer follow-up 6cd309.';
const DELIVERED = 'Hold the "winter" invoice. Reviewer follow-up 6cd309.';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("withholds a remote MCP rejection reason from Studio surfaces while delivering it to the model", async () => {
  const root = await mkdtemp(join(tmpdir(), "omega-studio-remote-mcp-reason-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const traceFile = join(root, "trace.json");
  const modelInputFile = join(root, "model-approval.json");
  await writeFile(join(root, "omega.studio.json"), JSON.stringify({ name: "review", entries: [
    { id: "desk", kind: "agent", module: "./agent.mjs", export: "desk" }
  ] }));
  await mkdir(join(root, "node_modules/@omega"), { recursive: true });
  const core = await realpath(fileURLToPath(new URL("../../../core", import.meta.url)));
  await symlink(core, join(root, "node_modules/@omega/core"), "dir");
  await writeFile(join(root, "agent.mjs"), `
    import { agent, createOmega, FileTraceSink } from "@omega/core";
    import { functionModel } from "@omega/core/testing";
    import { writeFileSync } from "node:fs";
    const provider = functionModel({ id: "review-model", stream: true, respond: async (request) => {
      const answer = await request.mcpApprover({ id: "mcp-ask-1", server: "invoices", tool: "send", arguments: "{}" });
      writeFileSync(${JSON.stringify(modelInputFile)}, JSON.stringify(answer));
      return "Reviewer said: " + answer.reason;
    } });
    export const desk = agent({ id: "desk", name: "Desk", instructions: "Handle invoices", model: provider.id, memory: false });
    export function app(studio) {
      return createOmega({ agents: [desk], providers: [provider], trace: new FileTraceSink(${JSON.stringify(traceFile)}), autoTracing: false, ...studio });
    }
  `);
  const host = await StudioWorkerHost.start({ target: { kind: "project", path: root }, root, startupMode: "serve",
    workerEntry: fileURLToPath(new URL("../../dist/worker/worker-main.js", import.meta.url)),
    typescript: { loader: "none", execArgv: [] }, env: { HOME: root, TMPDIR: root, LANG: "C" } });
  cleanups.push(() => host.close());
  expect(host.project.entries[0]?.loadError).toBeUndefined();
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite") });
  cleanups.push(() => devStore.close());
  const server = await startStudioServer({ dev: host, devStore, contentLane: "off", identity: { mode: "serve", deployment: null, authHandlers: false } });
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

  const thread = await client.createThread({ entryId: "desk" });
  const { id: runId } = await client.sendChatMessage(thread.id, { message: "Send the invoice." }, { background: true });
  let interruptId: string | undefined;
  await expect.poll(async () => {
    const { interrupts } = JSON.parse(await request(`/interrupts?runId=${runId}`)) as StudioInterruptList;
    const interrupt = interrupts.find(({ tool }) => tool?.toolName === "mcp:invoices/send");
    interruptId = interrupt?.id;
    return interrupt?.decisions;
  }, { timeout: 10_000 }).toEqual(["approve", "reject"]);

  const live: string[] = [];
  const stream = client.streamRun(runId, { lastEventId: "0", onFrame: (frame) => live.push(frame.data) });
  try {
    await expect.poll(() => live.some((data) => JSON.parse(data).kind === "studio.replayed"), { timeout: 10_000 }).toBe(true);
    const { run } = JSON.parse(await request(`/interrupts/${interruptId}/resolve`, { decision: "reject", reason: SUBMITTED })) as { run: StudioRunView };
    expect(run.status).toBe("succeeded");
    await stream.done;
    expect(live.some((data) => JSON.parse(data).kind === "workflow.finished")).toBe(true);
  } finally { stream.close(); }

  expect(JSON.parse(await readFile(modelInputFile, "utf8"))).toEqual({ approved: false, reason: DELIVERED, shareReason: true });

  const traceTree = await request(`/runs/${runId}/trace-tree`);
  const exported = await readFile(traceFile, "utf8");
  expect(JSON.parse(exported)).toEqual(expect.arrayContaining([expect.objectContaining({ kind: "tool.approval.resolved" })]));
  const receiptBytes = await request(`/receipts?runId=${runId}`);
  const { receipts } = JSON.parse(receiptBytes) as StudioReceiptList;
  expect(receipts.find((row) => row.action === "interrupt.resolve")?.detail).toMatchObject({ decision: "reject" });
  const replayed = await request(`/runs/${runId}/stream`);
  expect(replayed).toContain("event: workflow.finished");

  const surfaces = { "GET /trace-tree": traceTree, "trace.json": exported, "GET /receipts": receiptBytes, "live SSE": live.join("\n"), "replayed SSE": replayed };
  const forms = [SUBMITTED, DELIVERED].flatMap((text) => [text, JSON.stringify(text).slice(1, -1)]);
  for (const [surface, bytes] of Object.entries(surfaces)) {
    expect.soft(forms.some((form) => bytes.includes(form)), `${surface} exposes the rejection reason`).toBe(false);
  }
}, 40_000);
