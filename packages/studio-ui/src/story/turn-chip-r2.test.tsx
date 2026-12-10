// @vitest-environment jsdom
// A turn whose run started subagents carries the subagent chip: in the Graph's story, in the turn's header; in Chat, on
// the agent's reply. The chip opens the Subagents drawer for that turn's run. Without a way to open the drawer there
// is no chip.
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it, vi } from "vitest";
import type { StudioRunView } from "@omega/studio-protocol/client";
import type { TurnViewProps } from "./TurnView.js";

const seen = vi.hoisted(() => ({ chips: [] as { runId: string; status: string | undefined; onOpen: (runId: string) => void }[] }));
vi.mock("../subagents/subagent-chip.js", () => ({
  SubagentChip: (props: { runId: string; status?: string; onOpen: (runId: string) => void }) => {
    seen.chips.push({ runId: props.runId, status: props.status, onOpen: props.onOpen });
    return <button type="button" data-testid="subagent-chip" data-run={props.runId}>2 subagents</button>;
  }
}));
vi.mock("../fork/useParentRun.js", () => ({ useParentRun: () => undefined }));
vi.mock("./StepsGroup.js", () => ({ StepsGroup: () => null }));
vi.mock("./RunLineView.js", () => ({ RunLineView: () => null, ReplyRunLine: () => null }));
vi.mock("./AnswerView.js", () => ({ AnswerView: () => null }));
vi.mock("../drift/OlderGraphNote.js", () => ({ OlderGraphNote: () => null }));

const { TurnView } = await import("./TurnView.js");
const { Transcript } = await import("../chat/Transcript.js");

const at = "2026-11-16T00:00:00Z";
const view: StudioRunView = { id: "run_7", workflowId: "agent", traceId: "", status: "succeeded", createdAt: at, updatedAt: at, startedAt: at, endedAt: at,
  output: "Done", supersteps: 1, steps: [], checkpoints: [], threadId: "thread_1", entryId: "support" };
const version = { runId: view.id, number: 1, createdMs: Date.parse(at), relation: "as-written", parentNumber: undefined } as const;
const props = (extra: Partial<TurnViewProps>): TurnViewProps => ({ turn: { number: 1, versions: [version] }, version,
  record: { runId: view.id, status: "succeeded", view, totals: undefined, decisions: [], live: undefined },
  parent: undefined, agent: "Support", graph: undefined, selected: false, saysPageStatus: false, atRest: false, last: false,
  level: "answers", setLevel: () => undefined, canRetry: false, selectedNodeId: undefined, link: "#/t/thread_1?run=run_7",
  onSelectNode: () => undefined, onWhy: () => undefined, onPickVersion: () => undefined, onRetried: () => undefined, onDecided: () => undefined,
  canOpenRecord: true, primary: { kind: "composer" }, activeDecision: undefined, onChooseDecision: () => undefined, onRetryPlan: () => undefined, ...extra });

describe("the subagent chip on a turn", () => {
  it("sits in the Graph story's turn header and opens the drawer for that turn's run", () => {
    seen.chips = [];
    const opened: string[] = [];
    const html = renderToStaticMarkup(<TurnView {...props({ onSubagents: (runId) => opened.push(runId) })} />);
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector('.turn-head [data-testid="subagent-chip"]')?.getAttribute("data-run")).toBe("run_7");
    expect(seen.chips[0]!.status).toBe("succeeded");
    seen.chips[0]!.onOpen("run_7");
    expect(opened).toEqual(["run_7"]);
  });

  it("is absent where the drawer cannot open", () => {
    seen.chips = [];
    expect(renderToStaticMarkup(<TurnView {...props({})} />)).not.toContain("subagent-chip");
    expect(seen.chips).toHaveLength(0);
  });

  it("sits on each of Chat's agent replies and opens the drawer for that reply's run", () => {
    seen.chips = [];
    const opened: string[] = [];
    const html = renderToStaticMarkup(
      <Transcript messages={[
        { role: "user", turn: "t1", text: "Review PR 7" },
        { role: "agent", turn: "t1", runId: "run_7", status: "succeeded", text: "Reviewed", error: null, toolCalls: [] }
      ]} navigation={[]} title="Support" loading={false} showTools={false} actions={false} onChoose={() => undefined}
      onEdit={() => undefined} onRetry={() => undefined} onSubagents={(runId) => opened.push(runId)} />
    );
    const doc = new DOMParser().parseFromString(html, "text/html");
    expect(doc.querySelector('[data-role="agent"] [data-testid="subagent-chip"]')?.getAttribute("data-run")).toBe("run_7");
    expect(doc.querySelectorAll('[data-testid="subagent-chip"]')).toHaveLength(1);
    seen.chips[0]!.onOpen("run_7");
    expect(opened).toEqual(["run_7"]);
  });
});
