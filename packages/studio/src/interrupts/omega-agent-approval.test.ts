import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { functionModel } from "@omega/core/testing";
import { StudioClient, listInterrupts, resolveInterrupt } from "@omega/studio-protocol/client";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function start(root: string) {
  const entry = omegaAgentEntry({ id: "guarded", name: "Guarded", create: () => createOmegaAgent({ workspaceRoot: root,
    durableApprovals: true, provider: functionModel({ id: "guarded-scripted", stream: true, respond(request) {
      return request.messages.some((m) => m.role === "tool") ? "Guarded edit complete." : { toolCalls: [
        { id: "count-once", name: "workspace_edit", arguments: { path: "counter.txt", oldText: "counter:", newText: "counter:1" } }
      ] };
    } }) }) });
  const store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore: store, project: { root, name: "Guarded", source: "manifest", secretValues: [], entries: [
    { id: "guarded", kind: "omega-agent", label: "Guarded", source: { module: "guarded.ts", export: "guarded" }, body: omegaAgentEntryKind.load(entry) }
  ] } });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), async close() { await server.close(); store.close(); } };
}

it("restores the harness decision after restart, gives one resolve winner and executes the guarded edit once", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-approval-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "counter.txt"), "counter:");
  const first = await start(root);
  const thread = await first.client.createThread({ entryId: "guarded" });
  const waiting = await first.client.sendChatMessage(thread.id, { message: "Increment exactly once" });
  expect(waiting.status).toBe("waiting");
  await expect(first.client.sendChatMessage(thread.id, { message: "must wait" })).rejects.toMatchObject({ status: 409, code: "thread_busy" });
  await expect(first.client.previewFork(waiting.id, { checkpointId: waiting.checkpoints[0]!.id })).rejects.toMatchObject({ status: 409 });
  expect(await readFile(path.join(root, "counter.txt"), "utf8")).toBe("counter:");
  await first.close();
  const second = await start(root); cleanups.push(second.close);
  const list = await listInterrupts(second.client, { runId: waiting.id });
  expect(list.interrupts).toHaveLength(1);
  const interrupt = list.interrupts[0]!;
  expect(interrupt.kind).toBe("approval");
  expect(JSON.stringify(interrupt.input)).toContain("counter.txt");
  const race = await Promise.allSettled([1, 2].map(() => resolveInterrupt(second.client, interrupt.id, { decision: "approve", reason: "One guarded edit" })));
  expect(race.filter((r) => r.status === "fulfilled")).toHaveLength(1);
  const loser = race.find((r) => r.status === "rejected") as PromiseRejectedResult;
  expect(loser.reason.status).toBe(409);
  expect(loser.reason.details.receiptId).toBeTruthy();
  expect((await second.client.join(waiting.id)).status).toBe("succeeded");
  expect(await readFile(path.join(root, "counter.txt"), "utf8")).toBe("counter:1");
  await expect(second.client.fork(waiting.id, { checkpointId: waiting.checkpoints[0]!.id })).rejects.toMatchObject({ status: 409 });
});
