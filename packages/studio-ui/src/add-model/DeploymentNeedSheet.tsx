// Under omega serve, the sheet a send opens when the deployment lacks its model's credential (DeploymentNeedSheet). It
// stays in the page's initial load; the Add a model sheet (AddModelSheet.tsx) is a separate chunk (useModelGate.tsx).

import { useEffect, useRef, useState, type FormEvent, type ReactElement } from "react";
import { STUDIO_PRICES_CAPABILITY } from "@omega/studio-protocol/client";
import { ModelPrice } from "../calls/ModelPrice.js";
import { useModalFocus } from "../app/useModalFocus.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { CopyButton } from "../connection/CopyButton.js";
import { deploymentStillMissing, DEPLOYMENT_SETUP_WORDS, needLine } from "./add-model-state.js";
import { oneKeyProblem, readModelNeed, type StudioModelNeed } from "./model-access.js";
import "./add-model.css";

/**
 * The model's price line under the need line (ModelPrice: "No price set for <model>" and Set a price, or Remove this price),
 * there only when the model is named and the server serves prices; ModelPrice itself offers nothing otherwise.
 */
export function SheetModelPrice({ model, info }: { readonly model: string | null; readonly info: { readonly capabilities: readonly string[] } | undefined }): ReactElement | null {
  return model !== null && info?.capabilities.includes(STUDIO_PRICES_CAPABILITY) === true
    ? <ModelPrice model={model} unpriced say offer refresh={undefined} /> : null;
}

export interface AddModelSheetProps {
  readonly agent: string;
  readonly need: StudioModelNeed;
  /** Opened from a failure card whose model refused the credentials Studio found (not because none were found). */
  readonly refused?: boolean;
  /** true: go on with the send; false: stopped. */
  readonly done: (go: boolean) => void;
}

/**
 * Under omega serve: what Studio could not find in the deployment's environment, its setup line, Check again, and
 * Send anyway (the check is advisory: a deployment may get its credential another way). Nothing to type, nothing kept.
 */
export function DeploymentNeedSheet({ agent, need: first, done }: AddModelSheetProps): ReactElement {
  const { connection } = useConnection();
  const [need, setNeed] = useState(first);
  const [phase, setPhase] = useState<"idle" | "checking" | "still-missing" | "failed">("idle");
  const [problem, setProblem] = useState("");
  const sheet = useRef<HTMLFormElement>(null);
  const check = useRef<HTMLButtonElement>(null);
  useModalFocus(sheet, () => done(false));
  useEffect(() => { check.current?.focus(); }, []);
  const submit = async (event: FormEvent) => {
    event.preventDefault();
    if (phase === "checking") return;
    setPhase("checking");
    try {
      const next = await connection.call((api) => readModelNeed(api, need.entryId));
      setNeed(next);
      if (next.ready) done(true); else setPhase("still-missing");
    } catch (error) {
      setProblem(error instanceof Error ? error.message.trim().replace(/\.$/, "") : "");
      setPhase("failed");
    }
  };
  const line = phase === "checking" ? "Checking…" : phase === "still-missing" ? deploymentStillMissing(need)
    : phase === "failed" ? `That did not go through${problem === "" ? "" : ` (${problem})`}. Press Check again to try again.` : undefined;
  const command = oneKeyProblem(need) === undefined ? need.setupCommand : null;
  return (
    <div className="sheet-backdrop" data-testid="add-model">
      <form ref={sheet} className="sheet add-model" role="dialog" aria-modal="true" aria-labelledby="add-model-title" onSubmit={(event) => void submit(event)}>
        <h2 id="add-model-title" className="add-model-title">{agent} needs a model</h2>
        <p className="add-model-need" data-testid="add-model-need">{needLine(agent, need, false, true)}</p>
        <SheetModelPrice model={need.model} info={connection.info} />
        {command !== null && <span className="command-line"><code>{command}</code><CopyButton text={command} /></span>}
        <p className="muted">{DEPLOYMENT_SETUP_WORDS}</p>
        {line !== undefined && <p className={phase === "checking" ? "muted" : "form-problem"} role={phase === "checking" ? "status" : "alert"} data-testid="add-model-line">{line}</p>}
        <div className="add-model-actions">
          <button type="button" className="button" data-variant="secondary" onClick={() => done(false)}>Cancel</button>
          {/* Advisory under serve: the check reads variable names only, so the send is never refused here. */}
          <button type="button" className="button" data-variant="secondary" onClick={() => done(true)} data-testid="add-model-send-anyway">Send anyway</button>
          <button type="submit" className="button" data-variant="primary" ref={check} data-testid="add-model-check">Check again</button>
        </div>
      </form>
    </div>
  );
}
