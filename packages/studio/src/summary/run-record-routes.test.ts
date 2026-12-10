// The one run record (omega.run-record/v1) on omega serve's run routes: `GET /studio/v1/runs`, a thread's run list and
// `GET /studio/v1/runs/{runId}` each carry `runRecord`, derived once by studio-protocol's deriveRunRecord from the run and
// its event log. Read back over HTTP from a real Studio server on the Research team sample with a scripted house model
// (keyless, reporting usage, so the built-in price applies): the list row and the detail say the same steps, tokens, cost
// and status, and they agree with the run's totals route, which reads the same events.

import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterAll, beforeAll, describe, expect, it } from "vitest";
import { createOmega, InMemoryTraceSink, type ModelRequest } from "@omega/core";
import { functionModel } from "@omega/core/testing";
import {
  RUN_RECORD_SCHEMA, STUDIO_COMPONENT_SCHEMAS, validateStudioJsonSchema, withStudioToken,
  type RunRecordV1, type StudioRunListPage, type StudioRunTotals, type StudioRunView
} from "@omega/studio-protocol";
import { HOUSE_MODEL } from "../../samples/support-desk/entries/house-model.ts";
import { acmeDocs, acmeNumbers } from "../../samples/support-desk/entries/research-data.ts";
import { team } from "../../samples/support-desk/entries/research-team.ts";
import { loadWorkflowEntry } from "../project/kinds/workflow.js";
import type { StudioProject } from "../project/types.js";
import { startStudioServer, type StudioServerHandle } from "../server.js";
import { StudioDevStore } from "../store/dev-store.js";

const TOKEN = "studio_unit_test_token_run_record_000000000";
const fetch: typeof globalThis.fetch = (input, init) => globalThis.fetch(input, withStudioToken(TOKEN, init));
const document = { components: { schemas: STUDIO_COMPONENT_SCHEMAS } };
const QUESTION = "Why did refunds go up last month?";
const usage = (input: number, output: number) => ({ inputTokens: input, outputTokens: output, totalTokens: input + output });
const hasToolResult = (request: ModelRequest) => request.messages.some((message) => message.role === "tool");

let calls = 0;
const house = functionModel({
  id: HOUSE_MODEL,
  respond: async (request) => {
    calls += 1;
    const agent = request.agent.id;
    if (agent === "writer") return { content: "Refunds rose because of late parcels.", usage: usage(300, 40) };
    const name = agent === "numbers-researcher" ? "acme_numbers" : "acme_docs";
    if (hasToolResult(request) || request.tools.length === 0) return { content: `${agent} found three facts.`, usage: usage(220, 30) };
    return { content: "", usage: usage(120, 12), toolCalls: [{ id: `${name}-${calls}`, name, arguments: name === "acme_numbers" ? { metrics: [] } : { topics: ["refunds"] } }] };
  }
});

let server: StudioServerHandle;
let devStore: StudioDevStore;
let dir: string;

async function get<T>(route: string): Promise<{ status: number; body: T }> {
  const response = await fetch(server.url + route);
  return { status: response.status, body: await response.json() as T };
}
async function post<T>(route: string, body: unknown): Promise<{ status: number; body: T }> {
  const response = await fetch(server.url + route, { method: "POST", headers: { "content-type": "application/json" }, body: JSON.stringify(body) });
  return { status: response.status, body: await response.json() as T };
}

beforeAll(async () => {
  dir = mkdtempSync(path.join(tmpdir(), "omega-studio-run-record-"));
  const app = createOmega({ providers: [house], tools: [acmeNumbers, acmeDocs], trace: new InMemoryTraceSink() });
  const body = loadWorkflowEntry(team, { module: { app }, where: "./entries/research-team.ts#team" });
  const project: StudioProject = {
    name: "run-record-unit", root: process.cwd(), source: "manifest", secretValues: [],
    entries: [{ id: "research-team", kind: "team", label: "Research team", source: { module: "./entries/research-team.ts", export: "team" }, body }]
  };
  devStore = await StudioDevStore.open({ location: path.join(dir, "studio", "studio.sqlite") });
  server = await startStudioServer({ token: TOKEN, project, devStore });
}, 60_000);

afterAll(async () => {
  await server?.close();
  devStore?.close();
  rmSync(dir, { recursive: true, force: true });
});

describe("runRecord on the run routes", () => {
  let first: StudioRunView;
  let threadId: string;
  beforeAll(async () => {
    const thread = await post<{ id: string }>("/studio/v1/threads", {});
    threadId = thread.body.id;
    const started = await post<StudioRunView>(`/studio/v1/threads/${threadId}/runs`, { entry: "research-team", input: { question: QUESTION } });
    expect(started.status, JSON.stringify(started.body).slice(0, 400)).toBe(200);
    expect(started.body.status).toBe("succeeded");
    first = started.body;
    const second = await post<StudioRunView>(`/studio/v1/threads/${threadId}/runs`, { entry: "research-team", input: { question: "And the month before?" } });
    expect(second.body.status).toBe("succeeded");
  }, 60_000);

  it("the run detail carries a runRecord in the OpenAPI shape, with one number for steps, tokens, cost and status", async () => {
    const detail = await get<StudioRunView & { runRecord?: RunRecordV1 }>(`/studio/v1/runs/${first.id}`);
    expect(detail.status).toBe(200);
    const record = detail.body.runRecord!;
    expect(record).toBeDefined();
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunView" }, detail.body, document)).toEqual([]);
    expect(record.schema).toBe(RUN_RECORD_SCHEMA);
    expect(record).toMatchObject({ runId: first.id, status: "done", kind: "chat-turn", threadId, title: QUESTION });
    // Two researchers each made one tool call: 2 steps. Their model calls (five in all, with the writer's) are not steps.
    expect(record.steps).toEqual({ total: 2, finished: 2, failed: 0, running: 0, waitingApproval: 0, timedOut: 0 });
    const totals = (await get<StudioRunTotals>(`/studio/v1/runs/${first.id}/totals`)).body;
    expect(record.tokens?.total).toBe(totals.tokens.total);
    expect(record.steps.total).toBe(totals.toolCalls);
    if (totals.cost.unpriced.length === 0 && totals.cost.usd !== null) {
      expect(Number(record.cost?.amount)).toBeCloseTo(totals.cost.usd, 12);
      expect(record.cost).toMatchObject({ scope: "run", basis: "live_meter", currency: "USD" });
    } else {
      expect(record).not.toHaveProperty("cost");
    }
  });

  it("the run list and the thread's run list carry the same runRecord as the detail, one row per run", async () => {
    const detail = (await get<StudioRunView & { runRecord: RunRecordV1 }>(`/studio/v1/runs/${first.id}`)).body.runRecord;
    const page = await get<StudioRunListPage>("/studio/v1/runs");
    expect(page.status).toBe(200);
    expect(validateStudioJsonSchema({ $ref: "#/components/schemas/StudioRunListPage" }, page.body, document)).toEqual([]);
    expect(page.body.runs).toHaveLength(2);
    const row = page.body.runs.find((item) => item.id === first.id) as (typeof page.body.runs)[number] & { runRecord?: RunRecordV1 };
    expect(row.runRecord).toEqual(detail);
    const threadPage = await get<StudioRunListPage>(`/studio/v1/threads/${threadId}/runs`);
    const threadRow = threadPage.body.runs.find((item) => item.id === first.id) as { runRecord?: RunRecordV1 };
    expect(threadRow.runRecord).toEqual(detail);
    // Runs are counted as runs: two runs of one thread are two rows, each with its own record and turn.
    const records = page.body.runs.map((item) => (item as { runRecord: RunRecordV1 }).runRecord);
    expect(new Set(records.map((record) => record.runId)).size).toBe(2);
    expect(records.map((record) => record.turnIndex).sort()).toEqual([1, 2]);
  });
});
