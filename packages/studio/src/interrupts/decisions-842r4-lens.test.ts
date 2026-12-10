import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { canonicalJson } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";
import type { StudioInterruptResolved } from "@omega/studio-protocol";
import { StudioClient, listInterrupts, listReceipts } from "@omega/studio-protocol/client";
import { afterEach, expect, it } from "vitest";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("records the applied per-call verdict in a dispatch receipt", async () => {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-dispatch-receipt", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(path.join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  await Promise.all(["a.txt", "b.txt"].map((file) => writeFile(path.join(root, file), "before")));
  const entry = omegaAgentEntry({ id: "guarded", name: "Guarded", create: () => createOmegaAgent({ workspaceRoot: root,
    durableApprovals: true, provider: functionModel({ id: "guarded-two", stream: true, respond(request) {
      return request.messages.some((message) => message.role === "tool") ? "done" : { toolCalls: ["a", "b"].map((name) => ({
        id: `edit-${name}`, name: "workspace_edit", arguments: { path: `${name}.txt`, oldText: "before", newText: "after" }
      })) };
    } }) }) });
  const store = await StudioDevStore.open({ location: path.join(root, ".omega", "studio.sqlite") });
  cleanups.push(async () => { store.close(); });
  const server = await startStudioServer({ devStore: store, identity: { mode: "serve", deployment: null, authHandlers: false },
    project: { root, name: "Guarded", source: "manifest", secretValues: [], entries: [
      { id: "guarded", kind: "omega-agent", label: "Guarded", source: { module: "guarded.ts", export: "guarded" }, body: omegaAgentEntryKind.load(entry) }
    ] } });
  cleanups.push(() => server.close());
  const client = new StudioClient({
    baseUrl: server.url, token: server.token,
    fetch: (input, init) => { const headers = new Headers(init?.headers); headers.set("x-omega-preset-decision", JSON.stringify([{ id: null, readable: true }])); return fetch(input, { ...init, headers }); }
  });
  const thread = await client.createThread({ entryId: "guarded" });
  const waiting = await client.sendChatMessage(thread.id, { message: "Edit both" });
  const { interrupts } = await listInterrupts(client, { runId: waiting.id });
  expect(interrupts).toHaveLength(1);
  const interrupt = interrupts[0]!;
  const { requests } = interrupt.input as { requests: { callId: string }[] };
  expect(requests).toHaveLength(2);
  const calls = { [requests[0]!.callId]: true, [requests[1]!.callId]: false };
  const body = { decision: "approve", reason: "Private review note", calls };
  const actor = `dispatch.v1.${Buffer.from(JSON.stringify("reviewer")).toString("base64url")}`;
  const { receipt } = await client.send<StudioInterruptResolved>("POST", `/studio/v1/interrupts/${encodeURIComponent(interrupt.id)}/resolve`, body,
    { "x-omega-actor": actor });
  expect(await readFile(path.join(root, "a.txt"), "utf8")).toBe("after");
  expect(await readFile(path.join(root, "b.txt"), "utf8")).toBe("before");
  const { receipts } = await listReceipts(client, { interruptId: interrupt.id });
  expect(receipts).toMatchObject([receipt]);
  expect(receipt).toMatchObject({ actor: "dispatch:reviewer", detail: {
    decision: "mixed", calls, bodyHash: createHash("sha256").update(canonicalJson(body)).digest("base64url")
  } });
  expect(receipt.detail).not.toHaveProperty("reason");
});
