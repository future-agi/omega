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
    durableApprovals: true, provider: functionModel({ id: "guarded-two", stream: true, respond(request) {
      return request.messages.some((m) => m.role === "tool") ? "done" : { toolCalls: [
        { id: "edit-a", name: "workspace_edit", arguments: { path: "a.txt", oldText: "x:", newText: "x:1" } },
        { id: "edit-b", name: "workspace_edit", arguments: { path: "b.txt", oldText: "x:", newText: "x:1" } }
      ] };
    } }) }) });
  const store = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore: store, project: { root, name: "Guarded", source: "manifest", secretValues: [], entries: [
    { id: "guarded", kind: "omega-agent", label: "Guarded", source: { module: "guarded.ts", export: "guarded" }, body: omegaAgentEntryKind.load(entry) }
  ] } });
  return { client: new StudioClient({ baseUrl: server.url, token: server.token }), async close() { await server.close(); store.close(); } };
}

it("runs the approved call and denies the other in one Omega Agents suspension", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-per-call-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await writeFile(path.join(root, "a.txt"), "x:");
  await writeFile(path.join(root, "b.txt"), "x:");
  const server = await start(root); cleanups.push(server.close);
  const thread = await server.client.createThread({ entryId: "guarded" });
  const waiting = await server.client.sendChatMessage(thread.id, { message: "Edit both" });
  expect(waiting.status).toBe("waiting");
  const list = await listInterrupts(server.client, { runId: waiting.id });
  expect(list.interrupts).toHaveLength(1);
  const interrupt = list.interrupts[0]!;
  const requests = (interrupt.input as { requests: { callId: string }[] }).requests;
  expect(requests).toHaveLength(2);
  const [idA, idB] = [requests[0]!.callId, requests[1]!.callId];
  await expect(resolveInterrupt(server.client, interrupt.id, { decision: "approve", calls: { [idA]: true } })).rejects.toMatchObject({ status: 422 });
  await resolveInterrupt(server.client, interrupt.id, { decision: "approve", calls: { [idA]: true, [idB]: false } });
  expect((await server.client.join(waiting.id)).status).toBe("succeeded");
  expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("x:1");
  expect(await readFile(path.join(root, "b.txt"), "utf8")).toBe("x:");
});
