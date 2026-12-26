// The model choice in the chat bar and the composer's foot: which of the models the entry registered the next run or
// message uses. Shown only where the server will take one (the entry has exactly one changeable agent, run-model.ts)
// and at least one model can run; otherwise, and when the list cannot be read, nothing is shown. In a conversation it
// can keep the choice for the conversation's next runs, or stop keeping it. It agrees with the chosen assistant: an
// assistant that sets the model shows that model, disabled, and says which assistant set it.
//
// Keeping a model for the conversation, and stopping, change the conversation (a PATCH of it: threads:update). A caller whose
// list (info.caller.may) refuses that finds both off in the one refused-control look, with "Your role can't …" on its own line
// under each; choosing a model for the next run is not a change of the conversation and stays. A 403 that still comes back is
// said in the same voice (refusedOnAttempt); any other failure keeps its own words.

import { Suspense, useCallback, useEffect, useState, type ReactElement } from "react"; import { lazyPart } from "../app/lazy-part.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt, refusedReason } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { isEchoModel } from "../story/echo-model.js";
import { assistantModel } from "./assistant-words.js";
import { usePresets } from "./usePresets.js";
import { useModelChoice, useReadModels } from "./useModelChoice.js";
import "./presets.css";

const LazySwitchModelSheet = lazyPart("Switch to a real model", () => import("../add-model/SwitchModelSheet.js").then((found) => found.SwitchModelSheet), true);

export interface ModelPickerProps {
  readonly entryId: string;
  /** The conversation the choice can be kept for. */
  readonly threadId?: string | undefined;
  /** No choosing (a narrow window). */
  readonly readOnly?: boolean;
  /** The label is drawn as "Model" (Run settings) instead of being read aloud only. */
  readonly visibleLabel?: boolean;
}

function ownText(value: unknown, key: string): string | undefined {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) && typeof (value as Record<string, unknown>)[key] === "string"
    ? (value as Record<string, string>)[key] : undefined;
}

export function ModelPicker({ entryId, threadId, readOnly = false, visibleLabel = false }: ModelPickerProps): ReactElement | null {
  const { connection, gate } = useConnection();
  const ready = gate.kind === "ready";
  const presets = usePresets(entryId);
  const choice = useModelChoice(entryId);
  const [kept, setKept] = useState<string | null>(null);
  const [reads, setReads] = useState(0);
  const [problem, setProblem] = useState<string | undefined>();
  const [switching, setSwitching] = useState(false);
  const keepRefused = refusedReason(connection.info, "threads:update");
  useEffect(() => {
    if (threadId === undefined || !ready) { setKept(null); return; }
    let current = true;
    connection.call((api) => api.getThread(threadId)).then(
      (thread) => { if (current) setKept(ownText(thread, "model") ?? null); },
      () => { if (current) setKept(null); }
    );
    return () => { current = false; };
  }, [connection, threadId, ready, reads]);
  useEffect(() => {
    if (typeof window === "undefined") return;
    const onSwitched = (event: Event) => {
      const detail = (event as CustomEvent<{ entryId?: string; threadId?: string; model?: string }>).detail;
      if (detail === undefined) return;
      if (detail.entryId !== undefined && detail.entryId !== entryId) return;
      if (detail.threadId !== undefined && threadId !== undefined && detail.threadId !== threadId) return;
      if (typeof detail.model === "string" && detail.model.length > 0) {
        if (threadId !== undefined) setKept(detail.model);
        choice.choose(detail.model);
      }
      setReads((count) => count + 1);
    };
    window.addEventListener("omega:thread-model-switched", onSwitched);
    return () => window.removeEventListener("omega:thread-model-switched", onSwitched);
  }, [entryId, threadId, choice]);
  const keep = useCallback((model: string | null) => {
    if (threadId === undefined || keepRefused !== null) return;
    setProblem(undefined);
    connection.call((api) => api.updateThread(threadId, { model })).then(
      () => setReads((count) => count + 1),
      (error: unknown) => {
        setProblem(refusedOnAttempt(error, "threads:update", connection.info) ?? (error instanceof Error ? error.message : String(error)));
        setReads((count) => count + 1);
      }
    );
  }, [connection, threadId, keepRefused]);

  const catalog = presets.catalog;
  const changeable = catalog === undefined ? [] : catalog.options.agents.filter((agent) => !agent.inline);
  const single = changeable.length > 0 && new Set(changeable.map((agent) => agent.agentId)).size === 1 ? changeable[0] : undefined;
  useReadModels(entryId, single !== undefined);
  const models = choice.models ?? [];
  if (single === undefined || models.length === 0) return null;
  const id = `model-picker-${entryId}`;
  // The chosen assistant's own model wins over the model choice: show it, locked, and say who set it.
  const set = assistantModel(presets.chosen, presets.version);
  const setName = set === undefined ? undefined : models.find((model) => model.id === set);
  return (
    <div className="preset-picker model-picker" data-testid="model-picker-wrap">
      {!readOnly && (
        <>
          <label className={visibleLabel ? "preset-label" : "sr-only"} htmlFor={id}>{visibleLabel ? "Model" : "Model for the next run"}</label>
          {set !== undefined && presets.chosen !== null
            ? (
              <>
                <select id={id} className="preset-select" data-testid="model-picker" value={set} disabled>
                  <option value={set} title={set}>{(setName === undefined ? undefined : ownText(setName, "displayName")) ?? set}</option>
                </select>
                <span className="quiet" data-testid="model-set-by">{`set by ${presets.chosen.name}`}</span>
              </>
            )
            : (
              <select id={id} className="preset-select" data-testid="model-picker" value={choice.chosen ?? kept ?? ""}
                onChange={(event) => choice.choose(event.target.value === "" ? undefined : event.target.value)}>
                {[
                  <option key="__default__" value="">{isEchoModel(single.model) ? "Default (echo — offline stub)" : `Default (${single.model})`}</option>,
                  ...((choice.chosen ?? kept) !== null && (choice.chosen ?? kept) !== undefined && !models.some((model) => model.id === (choice.chosen ?? kept))
                    ? [<option key={`__chosen__:${choice.chosen ?? kept}`} value={(choice.chosen ?? kept)!} title={(choice.chosen ?? kept)!}>{(choice.chosen ?? kept)!}</option>]
                    : []),
                  ...models.map((model) => (
                    <option key={model.id} value={model.id} title={model.id}>{ownText(model, "displayName") ?? model.id}</option>
                  ))
                ]}
              </select>
            )}
          {set === undefined && choice.chosen === undefined && (kept === null || isEchoModel(kept)) && isEchoModel(single.model) && (
            <button type="button" className="link-button" data-testid="picker-switch-model" onClick={() => setSwitching(true)}>
              Switch to a real model
            </button>
          )}
          {set === undefined && threadId !== undefined && choice.chosen !== undefined && choice.chosen !== kept && (
            <span className="refused-control">
              <button type="button" className="link-button" data-testid="keep-model" disabled={keepRefused !== null} data-refused={keepRefused === null ? undefined : true}
                title={keepRefused ?? undefined} onClick={() => keep(choice.chosen!)}>Keep for this chat</button>
              <RefusedNote reason={keepRefused} className="refused-line" />
            </span>
          )}
        </>
      )}
      {kept !== null && (
        <>
          <span className="quiet" data-testid="thread-model">This chat uses {kept}.</span>
          {!readOnly && (
            <span className="refused-control">
              <button type="button" className="link-button" data-testid="stop-keeping-model" disabled={keepRefused !== null} data-refused={keepRefused === null ? undefined : true}
                title={keepRefused ?? undefined} onClick={() => keep(null)}>Stop keeping</button>
              <RefusedNote reason={keepRefused} className="refused-line" />
            </span>
          )}
        </>
      )}
      {problem !== undefined && <span className="form-problem" role="alert" data-testid="model-problem">{problem}</span>}
      {switching && (
        <Suspense fallback={null}>
          <LazySwitchModelSheet entryId={entryId} threadId={threadId} close={() => setSwitching(false)} onSwitched={() => setReads((count) => count + 1)} />
        </Suspense>
      )}
    </div>
  );
}
