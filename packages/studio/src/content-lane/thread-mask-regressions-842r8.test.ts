import { randomUUID } from "node:crypto";
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { agent, agentStep, approvalStep, createOmega, defineWorkflow, outputStep, tool, workflowEdge } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import { StudioClient, withStudioToken, type StudioContentLane, type StudioInterruptList, type StudioInterruptResolved,
  type StudioRunTotals, type StudioRunView, type StudioThreadStateUpdateResult, type StudioTraceTree } from "@omega/studio-protocol";
import { afterEach, describe, expect, it, vi } from "vitest";
import { loadChatAgentEntry } from "../chat/agent-kind.js";
import { StudioInterrupts } from "../interrupts/interrupts.js";
import type { StudioProject } from "../project/types.js";
import { dropPostgresStudioRunStoreSchema } from "../runs/postgres-run-store.js";
import { openStudioRunStoreUrl } from "../runs/run-store-url.js";
import { startStudioServer } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";
import { studioApproveTool } from "../tool-approvals/attempt-scope.js";
import { REVIEWER_NOTE_WITHHELD } from "./reviewer-notes.js";

const POSTGRES = process.env.OMEGA_TEST_POSTGRES_URL;
const FIRST = "Ask the reviewer for a packet";
const FOLLOW_UP = "Repeat the earlier packet";
const NOTE = 'Reviewer packet "blue" r8-47c2';
const cleanups: Array<() => void | Promise<void>> = [];
afterEach(async () => { for (const cleanup of cleanups.splice(0).reverse()) await cleanup(); });

async function fixture(external: boolean) {
  const fixtures = fileURLToPath(new URL("../../../../.omega/studio-thread-mask-regressions-842r8", import.meta.url));
  await mkdir(fixtures, { recursive: true });
  const root = await mkdtemp(join(fixtures, "fixture-"));
  cleanups.push(() => rm(root, { recursive: true, force: true }));
  const schema = `omega_mask_regressions_${randomUUID().replaceAll("-", "")}`;
  const remote = external ? await openStudioRunStoreUrl(POSTGRES!, { schema, masks: { key: Buffer.alloc(32, 3), deployment: "mask-regressions" } }) : undefined;
  if (remote !== undefined) cleanups.push(() => dropPostgresStudioRunStoreSchema(POSTGRES!, schema), () => remote.close());
  const store = await StudioDevStore.open({ location: join(root, "studio.sqlite"), ...(remote === undefined ? {} : { runStore: remote.store, runs: remote.runs }) });
  cleanups.push(() => store.close());
  const model = functionModel({ id: "mask-regression-model", stream: true, respond: ({ messages }) => {
    const newestFirst = [...messages].reverse();
    const user = newestFirst.find((message) => message.role === "user" && message.metadata?.omegaApproval === undefined)?.content;
    if (user === FIRST) {
      const answer = newestFirst.find((message) => message.role === "tool");
      if (answer === undefined) return { content: "", toolCalls: [{ id: "packet", name: "packet", arguments: {} }] };
      return (JSON.parse(String(answer.content)) as { response: string }).response;
    }
    if (user === FOLLOW_UP) return String(messages.find((message) => message.role === "assistant")?.content);
    return String(user);
  } });
  const packet = tool({ name: "packet", description: "Fetch a packet", inputSchema: {}, annotations: { approval: { mode: "always" } },
    execute() { throw new Error("Respond ran the tool"); } });
  const desk = agent({ id: "desk", name: "Desk", model: model.id, instructions: "Find packets.", memory: false, tools: [packet] });
  const app = createOmega({ providers: [model], agents: [desk], approveTool: studioApproveTool });
  const workflow = defineWorkflow({ id: "review", name: "Review", steps: [approvalStep("review", { approvalId: "review", reason: "Review the packet." }),
    agentStep("answer", desk, { input: "{{nodes.review.response}}" }), outputStep("finish")],
    edges: [workflowEdge("review", "answer", { condition: { path: "output.approved", equals: false } }), workflowEdge("answer", "finish")] });
  const project: StudioProject = { name: "Thread mask regressions", root, source: "manifest", secretValues: [], entries: [
    { id: "desk", kind: "agent", label: "Desk", source: { module: "./desk.ts", export: "desk" }, body: loadChatAgentEntry(desk, { module: { app }, where: "./desk.ts#desk" }) },
    { id: "review", kind: "workflow", label: "Review", source: { module: "./review.ts", export: "review" },
      body: { workflow: workflow.workflow, agents: [], tools: [], fixture: { workflow: workflow.workflow, definition: workflow, app } } }
  ] };
  return {
    store,
    async start(contentLane: StudioContentLane) {
      const server = await startStudioServer({ project, devStore: store, contentLane, ...(remote?.masks === undefined ? {} : { sharedMasks: remote.masks }) });
      cleanups.push(() => server.close());
      const client = new StudioClient({ baseUrl: server.url, token: server.token });
      return { server, client };
    }
  };
}

async function waitingReview(client: StudioClient, runId: string, kind: "tool" | "approval") {
  const pending = async () => (await client.send<StudioInterruptList>("GET", `/studio/v1/interrupts?runId=${runId}`))
    .interrupts.find((row) => row.kind === kind && row.status === "pending");
  await expect.poll(async () => (await pending())?.decisions, { timeout: 10_000 }).toContain("respond");
  const { id } = (await pending())!;
  return (response: string, reason?: string) => client.send<StudioInterruptResolved>("POST", `/studio/v1/interrupts/${id}/resolve`, { decision: "respond", response, reason });
}

for (const external of [false, true]) {
  describe.skipIf(external && POSTGRES === undefined)(external ? "Postgres thread mask" : "SQLite thread mask", () => {
    it("reads review provenance after the run joined with early headers settles", async () => {
      const h = await fixture(external), { server, client } = await h.start("off");
      const thread = await client.createThread({ entryId: "desk" });
      const first = await client.sendChatMessage(thread.id, { message: FIRST }, { background: true });
      const resolve = await waitingReview(client, first.id, "tool");
      const joining = await fetch(`${server.url}/studio/v1/runs/${first.id}/join`, withStudioToken(server.token, {
        headers: { Prefer: "respond-early" }, signal: AbortSignal.timeout(12_000)
      }));
      expect(joining.status).toBe(200);
      await resolve(NOTE);
      const body = await joining.json() as StudioRunView;
      expect((await client.getRun(first.id)).output).toBe(REVIEWER_NOTE_WITHHELD);
      expect(body.output).toBe(REVIEWER_NOTE_WITHHELD);
    }, 30_000);

    it("keeps the transcript envelope when notes match a role and a turn ID", async () => {
      const h = await fixture(external), { client } = await h.start("off");
      const thread = await client.createThread({ entryId: "desk" });
      const first = await client.sendChatMessage(thread.id, { message: FIRST }, { background: true });
      const resolve = await waitingReview(client, first.id, "tool");
      const before = await client.chat(thread.id);
      const turn = before.transcript[0]!.turn;
      await resolve("agent", turn);
      const chat = await client.chat(thread.id);
      expect(chat.transcript[0]).toMatchObject({ role: "user", turn, text: FIRST });
      expect(chat.transcript[1]).toMatchObject({ role: "agent", turn, runId: first.id, text: REVIEWER_NOTE_WITHHELD });
    }, 30_000);

    it("keeps historical totals and trace structure when the instruction matches timestamp punctuation", async () => {
      const h = await fixture(external), local = await h.start("local");
      const thread = await local.client.createThread({ entryId: "desk" });
      const first = await local.client.sendChatMessage(thread.id, { message: FIRST }, { background: true });
      await (await waitingReview(local.client, first.id, "tool"))(":");
      const second = await local.client.sendChatMessage(thread.id, { message: FOLLOW_UP });
      const totalsPath = `/studio/v1/runs/${second.id}/totals`, tracePath = `/studio/v1/runs/${second.id}/trace-tree`;
      const totals = await local.client.send<StudioRunTotals>("GET", totalsPath);
      const tree = await local.client.send<StudioTraceTree>("GET", tracePath);
      expect(totals.modelCalls).toBeGreaterThan(0);
      expect(tree.nodes.some(({ kind }) => kind === "model")).toBe(true);
      await local.server.close();
      const off = await h.start("off");
      expect(await off.client.send<StudioRunTotals>("GET", totalsPath)).toEqual(totals);
      const masked = await off.client.send<StudioTraceTree>("GET", tracePath);
      const structure = ({ nodes, contentLane: _lane, ...header }: StudioTraceTree) => ({ ...header, nodes: nodes.map((node) => ({
        id: node.id, parentId: node.parentId, kind: node.kind, status: node.status, startedAt: node.startedAt, endedAt: node.endedAt,
        offsetMs: node.offsetMs, durationMs: node.durationMs
      })) });
      expect(structure(masked)).toEqual(structure(tree));
      const projected = masked.nodes.find((node) => node.kind === "step" && node.nodeId === "desk");
      expect(projected).toMatchObject({ output: { content: REVIEWER_NOTE_WITHHELD } });
    }, 30_000);

    it("does not read reviewer provenance to select a checkpoint for execution", async () => {
      const h = await fixture(external), { client } = await h.start("off");
      const thread = await client.createThread({ entryId: "desk" });
      for (let i = 0; i < 4; i++) await client.runOnThread(thread.id, { input: `Ordinary turn ${i}` });
      const provenance = vi.spyOn(StudioInterrupts.prototype, "toolReviewNotes");
      try {
        await expect(client.runOnThread(thread.id, { input: "Ordinary input", checkpointId: "missing" }))
          .rejects.toMatchObject({ status: 404, code: "checkpoint_not_found" });
        expect(provenance).not.toHaveBeenCalled();
      } finally { provenance.mockRestore(); }
    }, 30_000);
  });
}

// The thread state write route uses the SQLite thread store.
it("writes back the raw node output when values is omitted (SQLite)", async () => {
  const h = await fixture(false), { client } = await h.start("off");
  const thread = await client.createThread({ entryId: "review" });
  const initial = await client.runOnThread(thread.id, { input: "Review this packet" });
  const parent = (await (await waitingReview(client, initial.id, "approval"))(NOTE)).run;
  const at = parent.checkpoints.find((cp) => cp.phase === "after_superstep" && cp.nextNodeIds.includes("finish"))!;
  expect(JSON.stringify(at.state)).toContain(REVIEWER_NOTE_WITHHELD);
  const write = await client.send<StudioThreadStateUpdateResult>("POST", `/studio/v1/threads/${thread.id}/state`, { asNode: "answer", checkpointId: at.id });
  expect(write.run.status).toBe("paused");
  expect(write.state.values).toMatchObject({ nodes: { answer: { content: REVIEWER_NOTE_WITHHELD } } });
  const stored = await h.store.runs.get(write.run.id);
  expect(stored?.run.checkpoints.at(-1)?.state).toMatchObject({ nodes: { answer: { content: NOTE } } });
}, 30_000);
