import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioContentLane, type StudioInterruptList, type StudioRunView } from "@omega/studio-protocol";
import { afterEach, describe, expect, it } from "vitest";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { REVIEWER_NOTE_WITHHELD } from "../content-lane/reviewer-notes.js";
import type { StudioProject } from "../project/types.js";
import { openPostgresPool } from "../runs/postgres-connection.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";

const postgresUrl = process.env.OMEGA_TEST_POSTGRES_URL;
const FIRST = "Ask the reviewer for a packet";
const RESPONSE = 'Reviewer packet "blue" r8-47c2';
const REASON = "private reviewer reason r8-051b";
const FOLLOW_UP = `Recall the earlier packet; context: ${REASON}`;
const PRIVATE_KEY = "studioCopiedToolReviewForms";
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(external: boolean) {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-copy-provenance-842r8", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, "case-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const schema = `omega_copy_provenance_${randomUUID().replaceAll("-", "")}`;
  const remote = external ? await openStudioRunStoreUrl(postgresUrl!, { schema, masks: { key: Buffer.alloc(32, 3), deployment: "copy-provenance-842r8" } }) : undefined;
  if (remote !== undefined) cleanups.push(() => dropPostgresStudioRunStoreSchema(postgresUrl!, schema), () => remote.close());
  const sql = external ? await openPostgresPool(postgresUrl!, schema, 1) : undefined;
  if (sql !== undefined) cleanups.push(async () => { await sql.end(); });
  const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite"), ...(remote === undefined ? {} : { runStore: remote.store, runs: remote.runs }) });
  cleanups.push(() => devStore.close());

  const model = functionModel({ id: "copy-provenance-model", stream: true, respond: ({ messages }) => {
    const newest = [...messages].reverse();
    const user = newest.find((message) => message.role === "user")?.content;
    if (user !== FIRST) return "Found the packet";
    const answer = newest.find((message) => message.role === "tool");
    return answer === undefined ? { content: "", toolCalls: [{ id: "packet", name: "packet", arguments: {} }] }
      : (JSON.parse(String(answer.content)) as { response: string }).response;
  } });
  const packet = tool({ name: "packet", description: "Fetch a packet", inputSchema: {}, annotations: { approval: { mode: "always" } },
    execute() { throw new Error("A Respond decision must not execute the tool"); } });
  const desk = agent({ id: "desk", name: "Desk", model: model.id, instructions: "Find packets.", memory: false, tools: [packet] });
  const app = createOmega({ providers: [model], agents: [desk], approveTool: studioApproveTool });
  const project: StudioProject = { name: "Copy provenance", root, source: "manifest", secretValues: [], entries: [{
    id: "desk", kind: "agent", label: "Desk", source: { module: "./desk.ts", export: "desk" }, body: loadChatAgentEntry(desk, { module: { app }, where: "./desk.ts#desk" })
  }] };

  return {
    devStore,
    async start(contentLane: StudioContentLane) {
      const server = await startStudioServer({ project, devStore, contentLane, ...(remote?.masks === undefined ? {} : { sharedMasks: remote.masks }) });
      cleanups.push(() => server.close());
      return { client: new StudioClient({ baseUrl: server.url, token: server.token }), close: () => server.close() };
    },
    async setStartAndInputMetadata(runId: string, start: string | null, threadId: string) {
      const entry = (await devStore.runStore.index.get(runId))!;
      const input = JSON.stringify({ ...entry.input, metadata: { ...entry.input.metadata, team: "green", relatedThread: threadId } });
      if (sql !== undefined) await sql.query("UPDATE studio_runs SET start_metadata_json = $1, input_json = $2 WHERE id = $3", [start, input, runId]);
      else devStore.sqlite.prepare("UPDATE studio_runs SET start_metadata_json = ?, input_json = ? WHERE id = ?").run(start, input, runId);
    }
  };
}

async function reviewedTurn(client: StudioClient, threadId: string) {
  const first = await client.sendChatMessage(threadId, { message: FIRST }, { background: true });
  const pending = async () => (await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${first.id}`)).interrupts.find(({ kind }) => kind === "tool");
  await expect.poll(async () => (await pending())?.decisions, { timeout: 10_000 }).toContain("respond");
  const { run } = await client.send<{ run: StudioRunView }>("POST", `/studio/v1/interrupts/${(await pending())!.id}/resolve`,
    { decision: "respond", response: RESPONSE, reason: REASON });
  expect(run.status).toBe("succeeded");
  return run.id;
}

const readRequest = (client: StudioClient, runId: string) => client.send<StudioRunView>("GET", `/studio/v1/runs/${runId}?include=request`);

for (const external of [false, true]) {
  describe.skipIf(external && !postgresUrl)(external ? "Postgres thread copy provenance" : "SQLite thread copy provenance", () => {
    it.each([
      { label: "legacy NULL start metadata", start: null, inherits: true },
      { label: "an explicit empty start record", start: "{}", inherits: false }
    ])("preserves request and history metadata when copying $label with capture off", async ({ start, inherits }) => {
      const h = await fixture(external), local = await h.start("local");
      const thread = await local.client.createThread({ entryId: "desk" });
      const runId = await reviewedTurn(local.client, thread.id);
      await h.setStartAndInputMetadata(runId, start, thread.id);
      const before = await readRequest(local.client, runId);
      expect(before.request?.metadata?.team).toBe(inherits ? "green" : undefined);
      await local.close();

      const off = await h.start("off");
      const copy = await off.client.copyThread(thread.id);
      const copiedRunId = copy.runs[0]!.id;
      const stored = await h.devStore.runStore.index.get(copiedRunId);
      expect(stored?.startMetadata?.[PRIVATE_KEY]).toContain(REASON);
      expect((await readRequest(off.client, copiedRunId)).request?.metadata?.team).toBe(inherits ? "green" : undefined);
      await off.close();

      const reopened = await h.start("local");
      const after = await readRequest(reopened.client, copiedRunId);
      expect(after.request?.metadata).toEqual(inherits ? { ...before.request?.metadata, relatedThread: copy.id } : undefined);
      const history = await reopened.client.queryThreadHistory(copy.id);
      expect(history.items.length).toBeGreaterThan(0);
      for (const item of history.items) {
        expect(item.metadata?.team).toBe(inherits ? "green" : undefined);
        expect(item.metadata?.relatedThread).toBe(inherits ? copy.id : undefined);
        expect(item.metadata?.[PRIVATE_KEY]).toBeUndefined();
      }
      const hidden = await reopened.client.queryThreadHistory(copy.id, { metadata: { [PRIVATE_KEY]: stored!.startMetadata![PRIVATE_KEY]! } });
      expect(hidden.items).toEqual([]);
    }, 45_000);

    it("keeps inherited reviewer forms after deleting an intermediate local copy", async () => {
      const h = await fixture(external), local = await h.start("local");
      const thread = await local.client.createThread({ entryId: "desk" });
      const reviewed = await reviewedTurn(local.client, thread.id);
      const followUp = await local.client.sendChatMessage(thread.id, { message: FOLLOW_UP });
      expect(JSON.stringify((await readRequest(local.client, followUp.id)).request)).toContain(REASON);
      expect(JSON.stringify(await h.devStore.runs.get(reviewed))).not.toContain(REASON);
      const intermediate = await local.client.copyThread(thread.id);
      expect((await h.devStore.runStore.index.get(intermediate.runs[0]!.id))?.startMetadata?.[PRIVATE_KEY]).toBeUndefined();
      await local.close();

      const off = await h.start("off");
      const copy = await off.client.copyThread(intermediate.id);
      const copiedFollowUp = copy.runs.at(-1)!.id;
      expect(JSON.stringify((await readRequest(off.client, copiedFollowUp)).request)).not.toContain(REASON);
      const deleted = await off.client.deleteThread(intermediate.id);
      expect(deleted.deletedRunIds).toEqual(expect.arrayContaining(intermediate.runs.map(({ id }) => id)));
      const bytes = JSON.stringify((await readRequest(off.client, copiedFollowUp)).request);
      expect(bytes).toContain(REVIEWER_NOTE_WITHHELD);
      expect(bytes).not.toContain(REASON);
    }, 45_000);
  });
}
