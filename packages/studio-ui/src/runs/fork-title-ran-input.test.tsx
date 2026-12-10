// A fork's row title on the Runs list reads the input it ran with: a fork that edited its input step shows that
// edited input (with "(fork of Run 1)"), a fork that inherited an edited input keeps it too, and a fork that did not
// edit its input keeps the original run's input.
import { renderToStaticMarkup } from "react-dom/server";
import { afterEach, describe, expect, it, vi } from "vitest";
import { StudioClient, type StudioRunListItem, type StudioRunView } from "@omega/studio-protocol/client";
import { RunsSheet } from "./RunsSheet.js";
import { ActionHost, controls } from "../presets/actions.test-helpers.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));
vi.mock("../app/useModalFocus.js", () => ({ useModalFocus: () => undefined }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));

const ORIGINAL = "run_orig_aaaa1111", EDITED_FORK = "run_edit_bbbb2222", PLAIN_FORK = "run_plain_cccc3333", CARRIED_FORK = "run_carry_dddd4444";
const ORIGINAL_INPUT = "My order 42 has not arrived";
const EDITED_INPUT = "My order 77 has not arrived";

const step = (nodeId: string, kind: "input" | "agent", superstep: number, input: unknown, output: unknown) => ({
  nodeId, superstep, kind, status: "succeeded", input, output,
  startedAt: "2026-11-19T10:00:00.000Z", endedAt: "2026-11-19T10:00:00.100Z"
});

const views: Record<string, StudioRunView> = {
  [ORIGINAL]: {
    id: ORIGINAL, workflowId: "wf", traceId: "trace-orig", entryId: "support", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:00:00.500Z",
    steps: [step("input", "input", 0, ORIGINAL_INPUT, ORIGINAL_INPUT), step("support", "agent", 1, ORIGINAL_INPUT, "Checking order 42.")],
    checkpoints: []
  } as unknown as StudioRunView,
  [EDITED_FORK]: {
    id: EDITED_FORK, workflowId: "wf", traceId: "trace-edit", entryId: "support", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:05:00.000Z", updatedAt: "2026-11-19T10:05:00.500Z",
    steps: [step("input", "input", 0, ORIGINAL_INPUT, EDITED_INPUT), step("support", "agent", 1, EDITED_INPUT, "Checking order 77.")],
    checkpoints: [],
    lineage: {
      relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-1", parentStep: 1, rootRunId: ORIGINAL,
      editedNodeIds: ["input"], inheritedNodeIds: [], reason: null, createdAt: "2026-11-19T10:05:00.000Z"
    }
  } as unknown as StudioRunView,
  [PLAIN_FORK]: {
    id: PLAIN_FORK, workflowId: "wf", traceId: "trace-plain", entryId: "support", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:07:00.000Z", updatedAt: "2026-11-19T10:07:00.500Z",
    steps: [step("input", "input", 0, ORIGINAL_INPUT, ORIGINAL_INPUT), step("support", "agent", 1, ORIGINAL_INPUT, "Rechecking order 42.")],
    checkpoints: [],
    lineage: {
      relation: "fork", parentRunId: ORIGINAL, parentCheckpointId: "cp-o-2", parentStep: 2, rootRunId: ORIGINAL,
      editedNodeIds: ["support"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:07:00.000Z"
    }
  } as unknown as StudioRunView,
  [CARRIED_FORK]: {
    id: CARRIED_FORK, workflowId: "wf", traceId: "trace-carry", entryId: "support", threadId: "thread-1", status: "succeeded",
    createdAt: "2026-11-19T10:09:00.000Z", updatedAt: "2026-11-19T10:09:00.500Z",
    steps: [step("input", "input", 0, ORIGINAL_INPUT, EDITED_INPUT), step("support", "agent", 1, EDITED_INPUT, "Rechecking order 77.")],
    checkpoints: [],
    lineage: {
      relation: "fork", parentRunId: EDITED_FORK, parentCheckpointId: "cp-e-2", parentStep: 2, rootRunId: ORIGINAL,
      editedNodeIds: ["support"], inheritedNodeIds: ["input"], reason: null, createdAt: "2026-11-19T10:09:00.000Z"
    }
  } as unknown as StudioRunView
};

const ORDER = [CARRIED_FORK, PLAIN_FORK, EDITED_FORK, ORIGINAL] as const;
const item = (id: string): StudioRunListItem => ({
  id, workflowId: "wf", traceId: `trace-${id}`, status: "succeeded", createdAt: views[id]!.createdAt, updatedAt: views[id]!.updatedAt,
  lastCheckpointId: null, threadId: "thread-1", entryId: "support", project: null
});
const thread = {
  id: "thread-1", entryId: "support", name: "", metadata: {}, createdAt: "2026-11-19T10:00:00.000Z", updatedAt: "2026-11-19T10:09:00.500Z",
  runs: [
    { id: ORIGINAL, status: "succeeded", toolCallWaiting: false },
    { id: EDITED_FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" },
    { id: PLAIN_FORK, status: "succeeded", toolCallWaiting: false, parentRunId: ORIGINAL, relation: "fork" },
    { id: CARRIED_FORK, status: "succeeded", toolCallWaiting: false, parentRunId: EDITED_FORK, relation: "fork" }
  ]
};
const fakeFetch = async (input: string): Promise<Response> => {
  const url = new URL(input);
  const json = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status, headers: { "content-type": "application/json" } });
  const path = decodeURIComponent(url.pathname);
  if (path === "/studio/v1/runs") return json({ runs: ORDER.map((id) => item(id)), total: ORDER.length, nextOffset: null });
  if (path === "/studio/v1/threads/thread-1") return json(thread);
  const run = /^\/studio\/v1\/runs\/([^/]+)$/.exec(path);
  if (run !== null && Object.hasOwn(views, run[1]!)) return json(views[run[1]!]);
  return json({ error: { code: "not_found", message: "Not in this fixture" } }, 404);
};
const api = new StudioClient({ baseUrl: "http://studio.test", token: "fixture-only", fetch: fakeFetch });
const connection = { call: <T,>(work: (client: StudioClient) => Promise<T>) => work(api), get info() { return { store: { deletesRuns: true } }; } };

let host: ActionHost | undefined;
afterEach(() => { host?.unmount(); host = undefined; });
const text = (html: string) => html.replace(/<[^>]*>/g, " ").replace(/&#x27;/g, "'").replace(/&amp;/g, "&").replace(/\s+/g, " ").trim();
const open = async () => {
  host = new ActionHost(() => <RunsSheet close={() => undefined} />);
  for (let round = 0; round < 8; round++) { await new Promise((resolve) => setTimeout(resolve, 0)); await host.settle(); }
  return host;
};
const titleOf = (sheet: ActionHost, runId: string): string => {
  const row = controls(sheet.tree, "runs-row").find((node) => (node.props as Record<string, unknown>)["data-run-id"] === runId);
  expect(row, `row for ${runId}`).toBeDefined();
  const title = controls(row!, "runs-row-title")[0];
  expect(title, `title for ${runId}`).toBeDefined();
  return text(renderToStaticMarkup(<>{title!}</>));
};

describe("Runs: a fork's row title reads the input it ran with", () => {
  it("titles an input-edited fork with its edited input and keeps the original's own input", async () => {
    const sheet = await open();
    expect(titleOf(sheet, EDITED_FORK)).toBe(`${EDITED_INPUT} (fork of Run 1)`);
    expect(titleOf(sheet, ORIGINAL)).toBe(ORIGINAL_INPUT);
  });

  it("keeps the original's input for a fork that did not edit its input", async () => {
    const sheet = await open();
    expect(titleOf(sheet, PLAIN_FORK)).toBe(`${ORIGINAL_INPUT} (fork of Run 1)`);
  });

  it("keeps the edited input for a fork that inherited an edited input step", async () => {
    const sheet = await open();
    expect(titleOf(sheet, CARRIED_FORK)).toBe(`${EDITED_INPUT} (fork of Run 2)`);
  });
});
