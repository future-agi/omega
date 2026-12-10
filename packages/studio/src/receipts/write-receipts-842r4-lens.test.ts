import { mkdir, mkdtemp, rm } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { approvalStep, defineWorkflow } from "@omega/core";
import { STUDIO_RECEIPT_HEADER, withStudioToken, type StudioRunView } from "@omega/studio-protocol";
import { StudioClient, listReceipts } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const NOTE = "Reviewer approved the draft reconciliation.";
const WITHHELD = "reviewer note withheld";
const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("applies the current content lane to an idempotent resume response", async () => {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-keyed-resume-review", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const flow = defineWorkflow({ id: "review", name: "Review", steps: [approvalStep("review", { reason: "Review the draft." })], edges: [] });
  const project: StudioProject = { root, source: "manifest", name: "Review", secretValues: [], entries: [
    { id: "review", kind: "workflow", label: "Review", source: { module: "review.ts", export: "review" },
      body: { workflow: flow.workflow, agents: [], tools: [], fixture: { workflow: flow.workflow, definition: flow } } }
  ] };
  const devStore = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  cleanups.push(async () => { devStore.close(); });
  let server: StudioServerHandle | undefined = await startStudioServer({ devStore, project, contentLane: "local" });
  cleanups.push(async () => { await server?.close(); });
  const local = new StudioClient({ baseUrl: server.url, token: server.token });
  const waiting = await local.run({ entry: "review", input: "draft" });
  expect(waiting.status).toBe("waiting");
  const retry = (handle: StudioServerHandle) => fetch(`${handle.url}/studio/v1/runs/${waiting.id}/resume`, withStudioToken(handle.token, {
    method: "POST", headers: { "content-type": "application/json", "idempotency-key": "resume-review" },
    body: JSON.stringify({ checkpointId: waiting.lastCheckpointId, approval: { nodeId: "review", approved: true, reason: NOTE } })
  }));
  const original = await retry(server);
  expect(original.status).toBe(200);
  const originalView: StudioRunView = await original.json();
  expect(JSON.stringify(originalView)).toContain(NOTE);
  const receiptId = original.headers.get(STUDIO_RECEIPT_HEADER);
  expect(receiptId).toBeTruthy();
  await server.close();
  server = undefined;
  server = await startStudioServer({ devStore, project, contentLane: "off" });
  const off = new StudioClient({ baseUrl: server.url, token: server.token });
  const current = await off.getRun(waiting.id);
  expect(JSON.stringify(current)).not.toContain(NOTE);

  const replay = await retry(server);
  expect(replay.status).toBe(200);
  expect(replay.headers.get("idempotent-replayed")).toBe("true");
  expect(replay.headers.get(STUDIO_RECEIPT_HEADER)).toBe(receiptId);
  const answer = await replay.text();
  expect(JSON.parse(answer)).toEqual(JSON.parse(JSON.stringify(originalView).replaceAll(NOTE, WITHHELD)));
  expect(answer).not.toContain(NOTE);
  const { receipts } = await listReceipts(off, { runId: waiting.id });
  expect(receipts.filter((receipt) => receipt.action === "run.resume").map((receipt) => receipt.id)).toEqual([receiptId]);
});
