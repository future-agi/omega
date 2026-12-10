import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agent, createOmega, tool } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, type StudioChatView, type StudioContentLane, type StudioInterruptList, type StudioInterruptResolved } from "@omega/studio-protocol";
import { listReceipts } from "@omega/studio-protocol/client";
import { afterEach, describe, expect, it } from "vitest";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { REVIEWER_NOTE_WITHHELD } from "../content-lane/reviewer-notes.js";
import type { StudioProject } from "../project/types.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";

const url = process.env.OMEGA_TEST_POSTGRES_URL;
const cleanups: (() => void | Promise<void>)[] = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

describe.each(["SQLite", "Postgres"] as const)("%s historical Chat and Respond receipts", (backend) => {
  it.skipIf(backend === "Postgres" && !url).each(["off", "local"] as const)("exposes capture mode %s after a load error and marks the receipt's disclosure", async (contentLane) => {
    const fixtures = fileURLToPath(new URL("../../../../.omega/studio-capture-label-842r7", import.meta.url));
    await mkdir(fixtures, { recursive: true });
    const root = await mkdtemp(join(fixtures, "fixture-"));
    cleanups.push(() => rm(root, { recursive: true, force: true }));
    const schema = `omega_capture_label_${randomUUID().replaceAll("-", "")}`;
    const external = backend === "Postgres"
      ? await openStudioRunStoreUrl(url!, { schema, masks: { key: Buffer.alloc(32, 7), deployment: "capture-label-842r7" } }) : undefined;
    if (external) cleanups.push(() => dropPostgresStudioRunStoreSchema(url!, schema), () => external.close());
    const devStore = await StudioDevStore.open({ location: join(root, "studio.sqlite"),
      ...(external === undefined ? {} : { runStore: external.store, runs: external.runs }) });
    cleanups.push(() => devStore.close());
    const got: unknown[] = [];
    const off = contentLane === "off";
    // A local instruction may literally match the mask; only receipt metadata distinguishes it.
    const note = off ? "Use the violet ledger for the refund." : REVIEWER_NOTE_WITHHELD;
    const model = functionModel({ id: "capture-label-842r7", stream: true, respond: ({ messages }) => {
      const answer = messages.findLast(({ role }) => role === "tool");
      if (!answer) return { content: "", toolCalls: [{ id: "refund", name: "refund", arguments: { amount: 80 } }] };
      const payload = typeof answer.content === "string" ? JSON.parse(answer.content) : answer.content;
      got.push(payload.response);
      return `Using this note: ${payload.response}`;
    } });
    const refund = tool({ name: "refund", description: "Refund", inputSchema: { amount: "number" },
      annotations: { approval: { mode: "always" } }, execute() { throw new Error("Respond must not execute the tool"); } });
    const helper = agent({ id: "helper", name: "Helper", model: model.id, instructions: "Help.", tools: [refund], memory: false });
    const app = createOmega({ providers: [model], agents: [helper], approveTool: studioApproveTool });
    const entry = { id: "helper", kind: "agent", label: "Helper", source: { module: "./helper.ts", export: "helper" } };
    const project: StudioProject = { name: "Capture label", root, source: "manifest", secretValues: [], entries: [
      { ...entry, body: loadChatAgentEntry(helper, { module: { app }, where: "./helper.ts#helper" }) }
    ] };
    const start = async (p: StudioProject, lane: StudioContentLane) => {
      const server = await startStudioServer({ project: p, devStore, contentLane: lane,
        ...(external?.masks === undefined ? {} : { sharedMasks: external.masks }) });
      cleanups.push(() => server.close());
      return { server, client: new StudioClient({ baseUrl: server.url, token: server.token }) };
    };
    const good = await start(project, contentLane);
    const thread = await good.client.createThread({ entryId: "helper" });
    const run = await good.client.sendChatMessage(thread.id, { message: "Refund my order." }, { background: true });
    const pending = async () => (await good.client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${run.id}`))
      .interrupts.find((row) => row.kind === "tool" && row.status === "pending");
    await expect.poll(async () => (await pending())?.decisions, { timeout: 10_000 }).toContain("respond");
    const route = `/studio/v1/interrupts/${(await pending())!.id}/resolve`;
    const resolve = (client: StudioClient) => client.send<StudioInterruptResolved>("POST", route,
      { decision: "respond", response: note }, { "idempotency-key": "respond-capture-label" });
    const resolved = await resolve(good.client);
    expect(got).toEqual([note]);
    expect(resolved.run.output).toBe(`Using this note: ${REVIEWER_NOTE_WITHHELD}`);
    expect.soft(resolved.receipt.detail).toMatchObject({ response: REVIEWER_NOTE_WITHHELD, responseWithheld: off });
    await good.server.close();

    const unavailable: StudioProject = { ...project, entries: [
      { ...entry, loadError: { code: "module_failed", message: "The agent module could not load.", hint: null } }
    ] };
    const historical = await start(unavailable, contentLane);
    const info = await historical.client.info();
    expect(info.project.loadErrors).toBe(1);
    expect(info.capabilities).not.toContain("chat");
    expect(info.capabilities).not.toContain("call-try");
    expect.soft(info.capabilities.includes("content-lane-off")).toBe(off);
    const chat = await historical.client.send<StudioChatView>("GET", `/studio/v1/threads/${thread.id}/chat`);
    const reply = chat.transcript.at(-1);
    expect(reply?.role === "agent" ? reply.toolCalls : undefined).toEqual([expect.objectContaining({
      result: { approval: "responded", respondedBy: "reviewer", response: REVIEWER_NOTE_WITHHELD }
    })]);
    const detailOf = async (client: StudioClient) => (await listReceipts(client, { runId: run.id })).receipts
      .find(({ id }) => id === resolved.receipt.id)?.detail;
    expect.soft(await detailOf(historical.client)).toMatchObject({ response: REVIEWER_NOTE_WITHHELD, responseWithheld: off });
    await historical.server.close();

    // An off view masks a local receipt even if its literal text is identical to the mask. An off write stays
    // withheld under local reads. Neither projection changes the original receipt's hash.
    const switched = await start(unavailable, off ? "local" : "off");
    const receipts = await listReceipts(switched.client, { runId: run.id });
    expect.soft(receipts.receipts.find(({ id }) => id === resolved.receipt.id)).toMatchObject({
      hash: resolved.receipt.hash,
      detail: { response: REVIEWER_NOTE_WITHHELD, responseWithheld: true }
    });
    const replay = await resolve(switched.client);
    expect.soft(replay.receipt).toMatchObject({
      id: resolved.receipt.id,
      hash: resolved.receipt.hash,
      detail: { response: REVIEWER_NOTE_WITHHELD, responseWithheld: true }
    });
    expect(got).toEqual([note]);
  }, 25_000);
});
