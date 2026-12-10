// A task's panel (UX spec §4.15): Task (its goal, who has it, where it sits and the output last checked),
// Evidence (the last certificate's verdict and evidence) and Attempts (every certificate it got, in order). It
// shows the task as of the scrubber's position, so dragging back shows what was known then. Evidence too long for
// its event was left out of it, never cut: the panel gives its length and points to the tree step's output.

import type { ReactElement } from "react";
import type { StudioTreeFold, StudioTreeFoldNode } from "@omega/studio-protocol/client";
import { SafeText } from "../render/SafeText.js";
import type { PanelTab, TreePanelTab } from "../router/routes.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { PanelTabs, type PanelTabItem } from "../state/PanelTabs.js";
import { attemptsMark, evidenceLeftOutWords, taskMark, taskStatusWord, verdictLook } from "./tree-words.js";

const TABS: readonly PanelTabItem[] = [{ id: "task", label: "Task" }, { id: "evidence", label: "Evidence" }, { id: "attempts", label: "Attempts" }];
const TREE_TABS: ReadonlySet<PanelTab> = new Set(TABS.map((item) => item.id));

export interface TreePanelProps {
  readonly nodeId: string;
  readonly fold: StudioTreeFold;
  readonly position: number;
  readonly tab: PanelTab | undefined;
  readonly selectTab: (tab: PanelTab) => void;
  readonly close: () => void;
}

export function TreePanel({ nodeId, fold, position, tab, selectTab, close }: TreePanelProps): ReactElement {
  const node = fold.nodes.find((item) => item.id === nodeId);
  const title = <><span className="panel-kicker">Task</span> {node?.goal ?? nodeId}</>;
  if (node === undefined) {
    return (
      <PanelFrame title={title} close={close} testId="tree-panel">
        <p className="muted">This task is not in the tree at event {position}.</p>
      </PanelFrame>
    );
  }
  const current = (tab !== undefined && TREE_TABS.has(tab) ? tab : "task") as TreePanelTab;
  return (
    <PanelFrame title={title} close={close} testId="tree-panel">
      <PanelTabs name="tree" label="Task views" tabs={TABS} current={current} select={selectTab}>
        {current === "task" && <TaskTab node={node} fold={fold} />}
        {current === "evidence" && <EvidenceTab node={node} />}
        {current === "attempts" && <AttemptsTab node={node} />}
      </PanelTabs>
    </PanelFrame>
  );
}

function TaskTab({ node, fold }: { readonly node: StudioTreeFoldNode; readonly fold: StudioTreeFold }): ReactElement {
  const parent = node.parentId === null ? undefined : fold.nodes.find((item) => item.id === node.parentId);
  const steps = fold.nodes.filter((item) => item.parentId === node.id);
  const mark = taskMark(node);
  const output = node.certificates.at(-1)?.output;
  return (
    <div className="inspect" data-testid="tree-task">
      <dl className="tree-facts">
        <dt>Goal</dt><dd data-testid="tree-goal">{node.goal}</dd>
        {node.revised && <><dt>Was</dt><dd data-testid="tree-first-goal">{node.firstGoal}</dd></>}
        <dt>Status</dt><dd data-testid="tree-status">{taskStatusWord(node.status)}{mark === undefined ? "" : ` · ${mark}`}</dd>
        {node.assignee !== null && <><dt>Assigned to</dt><dd>{node.assignee}</dd></>}
        <dt>Part of</dt><dd>{parent?.goal ?? "Nothing: this is the goal of the tree"}</dd>
        {steps.length > 0 && <><dt>Steps</dt><dd>{steps.map((step) => step.goal).join(" · ")}</dd></>}
        <dt>Solved</dt><dd>{node.attempts === 0 ? "Not yet" : `${node.attempts} ${node.attempts === 1 ? "time" : "times"}`}</dd>
      </dl>
      <h3 className="tree-subhead">Output last checked</h3>
      <SafeText value={output} testId="tree-output" empty="No output has been checked yet." />
    </div>
  );
}

function EvidenceTab({ node }: { readonly node: StudioTreeFoldNode }): ReactElement {
  const verdict = verdictLook(node.verdict);
  const last = node.certificates.at(-1);
  return (
    <div className="inspect" data-testid="tree-evidence">
      <p className="panel-line">
        <span className={`tree-chip tone-${verdict.tone}`} data-testid="tree-evidence-verdict">{verdict.word}</span>
        {last !== undefined && <span className="tree-cert-kind"> {last.composed ? "composition check" : "check"} · {last.certificateKind ?? "unnamed"}</span>}
      </p>
      {last === undefined
        ? <p className="muted">Not checked yet.</p>
        : last.evidenceLeftOut !== undefined
          ? <p className="muted" data-testid="tree-evidence-left-out">{evidenceLeftOutWords(last.evidenceLeftOut)}</p>
          : <SafeText value={last.evidence ?? ""} testId="tree-evidence-text" empty="The check gave no evidence." />}
    </div>
  );
}

function AttemptsTab({ node }: { readonly node: StudioTreeFoldNode }): ReactElement {
  const again = attemptsMark(node.attempts);
  return (
    <div className="inspect" data-testid="tree-attempts">
      <p className="panel-line">Solved {node.attempts} {node.attempts === 1 ? "time" : "times"}{again === undefined ? "" : ` (${again})`}.</p>
      {node.certificates.length === 0
        ? <p className="muted">No certificate yet.</p>
        : (
          <ol className="tree-attempts">
            {node.certificates.map((certificate) => {
              const look = verdictLook(certificate.verdict);
              return (
                <li key={certificate.seq} className="tree-attempt" data-testid="tree-attempt" data-attempt={certificate.attempt}
                  data-verdict={certificate.verdict} data-composed={certificate.composed}>
                  <span className="tree-attempt-head">
                    {certificate.composed ? "Composition check" : `Attempt ${certificate.attempt}`}
                    {" "}<span className={`tree-chip tone-${look.tone}`}>{look.word}</span>
                    <span className="muted"> · event {certificate.seq}</span>
                  </span>
                  {certificate.evidence !== null && <span className="tree-attempt-evidence">{certificate.evidence}</span>}
                  {certificate.evidenceLeftOut !== undefined && <span className="tree-attempt-evidence muted">{evidenceLeftOutWords(certificate.evidenceLeftOut)}</span>}
                </li>
              );
            })}
          </ol>
        )}
    </div>
  );
}
