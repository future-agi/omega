// The step panel (UX spec §3.2, §4.8): STEP <n> with State and Diff, opened from a step's ⋯ (Show the whole state after
// this step). The headline says what finished at that step and what comes next, and two buttons go to the step before and
// after it (so do [ and ]). Two tabs; `d` flips them.

import { useEffect, useRef, useState, type ReactElement } from "react";
import type { PanelProps } from "../app/registry.js";
import { ForkabilityChip } from "../drift/ForkabilityChip.js";
import { StepForkActions } from "../fork/ForkActions.js";
import { PanelFrame } from "../run/PanelFrame.js";
import { stepNumber } from "../graph/map-moment.js";
import { stepCheckpoints } from "../run/run-model.js";
import { STEP_TABS } from "../router/routes.js";
import { DiffView, type DiffMode } from "./DiffView.js";
import { stepHeadline } from "./lifecycle.js";
import { PanelTabs, type PanelTabItem } from "./PanelTabs.js";
import { StateView, type DetailLevel } from "./StateView.js";
import type { ValueMode } from "./ValueView.js";
import "./inspect.css";

const TABS: readonly PanelTabItem[] = [{ id: "state", label: "State" }, { id: "diff", label: "Diff" }];

export function StepPanel({ selection, run, graph, tab, selectTab, selectStep, close, readOnly, openFork }: PanelProps): ReactElement {
  const index = selection.kind === "step" ? selection.index : 0;
  const steps = run === undefined ? [] : stepCheckpoints(run);
  const step = steps[index];
  const current = tab !== undefined && STEP_TABS.has(tab) ? tab : "state";
  // Presentation choices outlive a step change, so stepping through a run keeps the same view.
  const [mode, setMode] = useState<ValueMode>("pretty");
  const [detail, setDetail] = useState<DetailLevel>("full");
  const [diffMode, setDiffMode] = useState<DiffMode>("changes");
  return (
    <PanelFrame title={<><span className="panel-kicker">Step</span> {step === undefined ? index + 1 : stepNumber(steps, index).step}</>} close={close} testId="step-panel">
      {step === undefined
        ? <p className="muted">This run has no step {index + 1}.</p>
        : (
          <>
            <p className="panel-line" data-testid="step-headline">{stepHeadline(steps, index)}</p>
            {selectStep !== undefined && steps.length > 1 && <StepMoves index={index} last={steps.length - 1} go={selectStep} />}
            <ForkabilityChip runId={run?.runId} status={run?.status} checkpointId={step.id} readOnly={readOnly} />
            <StepForkActions run={run} graph={graph} readOnly={readOnly} openFork={openFork} index={index} />
            <PanelTabs name="step" label="Step views" tabs={TABS} current={current} select={selectTab} toggleKey="d">
              {current === "state"
                ? <StateView checkpoint={step} mode={mode} setMode={setMode} detail={detail} setDetail={setDetail} />
                : <DiffView key={step.id} steps={steps} index={index} mode={diffMode} setMode={setDiffMode} />}
            </PanelTabs>
          </>
        )}
    </PanelFrame>
  );
}

/** To the step before and after. At the first and last step one of them goes away, and the other takes the focus it had. */
function StepMoves({ index, last, go }: { readonly index: number; readonly last: number; readonly go: (index: number) => void }): ReactElement {
  const box = useRef<HTMLDivElement>(null);
  const pressed = useRef(false);
  useEffect(() => {
    if (pressed.current && document.activeElement === document.body) box.current?.querySelector("button")?.focus();
    pressed.current = false;
  }, [index]);
  const move = (label: string, testId: string, to: number) => to < 0 || to > last ? null
    : <button type="button" className="link-button" data-testid={testId} onClick={() => { pressed.current = true; go(to); }}>{label}</button>;
  return <div className="step-moves" ref={box}>{move("← Previous step", "step-previous", index - 1)}{move("Next step →", "step-next", index + 1)}</div>;
}
