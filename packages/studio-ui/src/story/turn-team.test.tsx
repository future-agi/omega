// @vitest-environment jsdom
// A turn whose tool step ran a team (`app.run` on a planner, then a reviewer) names the agents that ran, from the
// `studio.agent_run` events the run stored, in the order they started. When the answer reads as those agents' words,
// each led by its name and a colon, it shows which agent said what; else it names them only. The answer stays one post.
import { act } from "react";
import { createRoot } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioAgentRun, StudioClient, StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";

type StreamArgs = Parameters<StudioClient["streamRunModes"]>;
const fake = vi.hoisted(() => ({ runs: [] as unknown[], streams: [] as unknown[][] }));
const connection = {
  api: {
    streamRunModes: (...args: StreamArgs) => {
      fake.streams.push(args);
      fake.runs.forEach((metadata, index) => args[2].onFrame({ id: String(index + 1), event: "events",
        data: JSON.stringify({ mode: "events", runId: args[0], seq: index + 1, ns: [], data: { kind: "studio.agent_run", metadata } }) }));
      return { done: new Promise<void>(() => undefined), close: () => undefined, lastEventId: () => undefined };
    }
  },
  report: () => undefined, subscribe: () => () => undefined, subscribeIdentity: () => () => undefined
};
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...await original<typeof import("../connection/ConnectionProvider.js")>(),
  useConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } }),
  useOptionalConnection: () => ({ connection, epoch: 0, gate: { kind: "ready" } })
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null }));
vi.mock("./TurnMenu.js", () => ({ TurnMenu: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: (props: { output: unknown }) => <div data-testid="answer-post">{String(props.output)}</div> }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const { TurnView } = await import("./TurnView.js");

const at = "2026-11-29T10:00:00.000Z";
const said = "Planner: The report is ready. Reviewer: I verified the report.";
const agentRun = (runId: string, agentId: string, agentName: string | null, status: StudioAgentRun["status"]): StudioAgentRun => ({
  protocol: "studio-agent-runs/1", runId, agentId, agentName, nodeId: "answer", status, startedAt: at, endedAt: status === "running" ? null : at
});
const team = [
  agentRun("run_p", "planner", "Planner", "running"), agentRun("run_p", "planner", "Planner", "succeeded"),
  agentRun("run_r", "reviewer", "Reviewer", "running"), agentRun("run_r", "reviewer", "Reviewer", "succeeded")
];
const props = (output: string): TurnViewProps => {
  const view: StudioRunView = { id: "run_7", workflowId: "desk", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
    output, supersteps: 3, steps: [], checkpoints: [], threadId: "thread_1", entryId: "desk" };
  const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
  return { turn: { number: 1, versions: [version] }, version,
    record: { runId: view.id, status: "succeeded", view, totals: undefined, decisions: [], live: undefined },
    parent: undefined, agent: "Desk", graph: undefined, selected: false, saysPageStatus: false, atRest: true, last: true,
    level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "#/t/thread_1?run=run_7",
    onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
    canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined };
};

let host: HTMLDivElement;
let unmount: () => Promise<void>;
beforeEach(() => { fake.runs = []; fake.streams = []; vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true); });
afterEach(async () => { await unmount(); host.remove(); vi.unstubAllGlobals(); });

async function mount(output: string): Promise<void> {
  host = document.createElement("div");
  document.body.append(host);
  const root = createRoot(host);
  await act(async () => root.render(<TurnView {...props(output)} />));
  // The team view is its own chunk: wait for it to load and open the run's events.
  for (let tick = 0; tick < 300 && fake.streams.length === 0; tick++) await act(async () => { await new Promise((resolve) => setTimeout(resolve, 10)); });
  await act(async () => { await new Promise((resolve) => setTimeout(resolve, 0)); });
  unmount = async () => act(async () => root.unmount());
}
const agents = () => [...host.querySelectorAll('[data-testid="turn-team-agent"]')].map((item) => [item.getAttribute("data-agent-id"), item.textContent]);
const lines = () => [...host.querySelectorAll('[data-testid="turn-team-line"]')].map((item) => [item.getAttribute("data-agent-id"), item.textContent]);

describe("a turn whose tool step ran a team", () => {
  it("names the agents that ran, in order, and shows which agent said what, with one answer post", async () => {
    fake.runs = team;
    await mount(said);
    expect(fake.streams[0]![0]).toBe("run_7");
    expect(fake.streams[0]![1]).toEqual(["events"]);
    expect(host.querySelector('[data-testid="turn-team"]')?.textContent).toContain("Planner and Reviewer answered in this turn");
    expect(agents()).toEqual([["planner", "Planner"], ["reviewer", "Reviewer"]]);
    expect(lines()).toEqual([["planner", "Planner The report is ready."], ["reviewer", "Reviewer I verified the report."]]);
    expect(host.querySelectorAll('[data-testid="answer-post"]')).toHaveLength(1);
    expect(host.querySelector('[data-testid="answer-post"]')?.textContent).toBe(said);
  });

  it("names the agents only when the answer is not their words led by their names", async () => {
    fake.runs = team;
    await mount("The report is ready and verified.");
    expect(agents()).toEqual([["planner", "Planner"], ["reviewer", "Reviewer"]]);
    expect(lines()).toEqual([]);
    expect(host.querySelectorAll('[data-testid="answer-post"]')).toHaveLength(1);
  });

  it("says an agent failed when its run failed, and uses the agent's id when it has no name", async () => {
    fake.runs = [agentRun("run_p", "planner", null, "running"), agentRun("run_p", "planner", null, "failed")];
    await mount(said);
    expect(agents()).toEqual([["planner", "planner"]]);
    expect(host.querySelector('[data-testid="turn-team"]')?.textContent).toContain("planner failed in this turn");
    expect(lines()).toEqual([]);
  });

  it("shows nothing when the run recorded no agent runs", async () => {
    await mount(said);
    expect(host.querySelector('[data-testid="turn-team"]')).toBeNull();
    expect(host.querySelectorAll('[data-testid="answer-post"]')).toHaveLength(1);
  });
});
