import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, expect, it } from "vitest";
import { createOmegaAgent } from "@omega/agent-harness/agents";
import { scriptedModel } from "@omega/core/testing";
import { StudioClient } from "@omega/studio-protocol";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { STUDIO_ENTRY_KINDS } from "../project/entry-kinds.js";
import { omegaAgentEntry, omegaAgentEntryKind } from "@omega/studio-adapter-omega-agents";

const cleanups: (() => Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

it("admits omega-agent Chat, exposes no fictional graph and refuses branch operations", async () => {
  const root = await mkdtemp(path.join(tmpdir(), "studio-agent-http-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const entry = omegaAgentEntry({ id: "helper", name: "Helper", create: () => createOmegaAgent({ workspaceRoot: root,
    provider: scriptedModel({ stream: true, turns: ["A real harness reply."] }) }) });
  expect(STUDIO_ENTRY_KINDS.some((kind) => kind.matches(entry) && kind.kind === "omega-agent")).toBe(true);
  const devStore = await StudioDevStore.open({ location: path.join(root, "studio.sqlite") });
  const server = await startStudioServer({ devStore, project: { root, name: "Agents", source: "manifest", secretValues: [], entries: [
    { id: "helper", kind: "omega-agent", label: "Helper", source: { module: "helper.ts", export: "helper" }, body: omegaAgentEntryKind.load(entry) }
  ] } });
  cleanups.push(async () => { await server.close(); devStore.close(); });
  const client = new StudioClient({ baseUrl: server.url, token: server.token });
  expect((await client.entryGraph("helper")).nodes).toEqual([]);
  const thread = await client.createThread({ entryId: "helper" });
  const run = await client.sendChatMessage(thread.id, { message: "hello" });
  expect(run.status).toBe("succeeded");
  const transcript = await client.chat(thread.id);
  expect(transcript.transcript.map((m) => m.text)).toEqual(["hello", "A real harness reply."]);
  await expect(client.retryChatReply(thread.id, run.id)).rejects.toMatchObject({ status: 409 });
  await expect(client.sendChatMessage(thread.id, { message: "branch", after: null })).rejects.toMatchObject({ status: 409 });
  expect((await client.chat(thread.id)).transcriptHash).toBe(transcript.transcriptHash);
  expect((await client.sendChatMessage(thread.id, { message: "second" })).status).toBe("succeeded");
  expect((await client.sendChatMessage(thread.id, { message: "third" })).status).toBe("succeeded");
  expect((await client.chat(thread.id)).transcript).toHaveLength(6);
});
