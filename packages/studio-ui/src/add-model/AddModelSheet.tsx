// Add a model (STUDIO-10X §6.16): the sheet the first send opens when the agent's model has no key here. Paste a key
// (for Vertex, a key file's path) for this session (kept in omega dev's memory only), run on a model whose key Studio
// found (labelled on every run; offered only when omega dev lists one), or set it up yourself and press r (or, when the
// setup is read only at start, start omega dev again). One primary action: Continue, or Check again after a saved key's
// model check fails. Esc (wherever focus is) or Cancel stops the send, and Tab stays inside the sheet. A failed save
// keeps its key so Continue tries again; a failed read after saving retries only the read. A gateway key is cleared
// when sent, restored only if saving fails. The pasted key never reaches browser storage. Under the ways, the sheet lists
// the providers Studio has a credential for and where each comes from (when omega dev serves `model-keys`): a key given
// this session has "Forget this key", which drops it and reads the sheet again; one from omega dev's environment says
// which variable it is read from, and is changed there.
// Under omega serve (DeploymentNeedSheet, no `model-keys`) the sheet only says what the deployment needs and its setup line: no key is given or forgotten
// from the page; Check again reads the need again, and Send anyway sends (the check is advisory there).

import { useEffect, useRef, useState, type ChangeEvent, type FormEvent, type KeyboardEvent, type ReactElement } from "react";
import { useModalFocus } from "../app/useModalFocus.js";
import { ownsModalFocus } from "../app/modal-stack.js";
import { useConnection } from "../connection/ConnectionProvider.js";
import { CopyButton } from "../connection/CopyButton.js";
import { KeyField } from "../connection/KeyField.js";
import { afterFailure, afterKeyCheck, initialSheet, isTyping, keyFieldType, needLine, oneKeyActionHint, phaseLine, usesCredits, USES_CREDITS_NOTE, waysFor, wayTitle, type SheetState, type Way } from "./add-model-state.js";
import {
  chooseModel, forgetSessionKey, forgotWords, giveSessionKey, MODEL_KEYS_CAPABILITY, oneKeyProblem, readKeySources, readModelNeed, type KeyCheck,
  type KeySource, type StudioModelNeed
} from "./model-access.js";
import "./add-model.css";

import { DeploymentNeedSheet, SheetModelPrice, type AddModelSheetProps } from "./DeploymentNeedSheet.js";

export { DeploymentNeedSheet, type AddModelSheetProps };

export interface GatedAddModelSheetProps extends AddModelSheetProps {
  readonly beneath?: boolean;
}

export function AddModelSheet({ agent, need: first, refused = false, done, beneath = false }: GatedAddModelSheetProps): ReactElement {
  const { connection } = useConnection();
  const [need, setNeed] = useState(first);
  const [state, setState] = useState<SheetState>(() => initialSheet(first));
  const [key, setKey] = useState("");
  const field = useRef<HTMLInputElement>(null);
  const sheet = useRef<HTMLFormElement>(null);
  useModalFocus(sheet, () => done(false), undefined, true, beneath);
  useEffect(() => { if (ownsModalFocus(sheet.current)) field.current?.focus(); }, []);
  // Checking disables the fieldset, which drops focus to the page (Chromium, WebKit) or leaves it on the disabled
  // Continue (Firefox): once the answer is in, focus the key/path for a paste-again answer, or Check again when the
  // key was saved and only readiness failed. Keep the existing alert as the notice's single live region; focusing
  // the recovery action must not repeat that notice. Focus deliberately moved elsewhere in the sheet stays.
  const continueButton = useRef<HTMLButtonElement>(null);
  useEffect(() => {
    if (state.phase === "idle" || state.phase === "checking" || !ownsModalFocus(sheet.current)) return;
    const active = document.activeElement;
    const readinessFailed = state.phase === "readiness-failed";
    if (active !== null && active !== document.body && active !== continueButton.current
      && !(readinessFailed && active === field.current) && sheet.current?.contains(active) === true) return;
    (state.way === "paste" && !readinessFailed ? field.current : continueButton.current)?.focus();
  }, [state.phase, state.way]);
  const busy = state.phase === "checking";
  const canKeys = connection.info?.capabilities.includes(MODEL_KEYS_CAPABILITY) === true;
  const [sources, setSources] = useState<readonly KeySource[]>([]);
  const [keysLine, setKeysLine] = useState<{ readonly text: string; readonly problem: boolean } | undefined>();
  const [forgetting, setForgetting] = useState(false);
  // Read again whenever a key may have been kept (`keysRead`), so a key given in this sheet can be forgotten from it.
  const [keysRead, setKeysRead] = useState(0);
  const keysLineRef = useRef<HTMLParagraphElement>(null);
  useEffect(() => {
    if (!canKeys) return;
    let alive = true;
    connection.call((api) => readKeySources(api)).then((next) => { if (alive) setSources(next); }, () => undefined);
    return () => { alive = false; };
  }, [connection, canKeys, keysRead]);
  const forget = async (source: KeySource) => {
    if (forgetting || busy) return;
    setForgetting(true);
    setKeysLine({ text: `Forgetting the ${source.name} key…`, problem: false });
    try {
      setSources(await connection.call((api) => forgetSessionKey(api, source.id)));
      setKeysLine({ text: forgotWords(source.name), problem: false });
      // The sheet says what is true now: the entry's need read again (a failed read keeps the one it has).
      try { setNeed(await connection.call((api) => readModelNeed(api, need.entryId))); } catch { /* kept */ }
    } catch (error) {
      const said = error instanceof Error ? error.message.trim().replace(/\.$/, "") : "";
      setKeysLine({ text: `Couldn't forget the ${source.name} key${said === "" ? "" : ` (${said})`}. Press Forget this key to try again.`, problem: true });
    } finally {
      setForgetting(false);
      // The pressed button may be gone with its row: focus stays in the sheet, on what it says now.
      keysLineRef.current?.focus();
    }
  };
  const failed = (error: unknown) => setState((current) => afterFailure(current, error));
  const lookAgain = async (savedKey = false) => {
    setState((current) => ({ ...current, phase: "checking" }));
    try {
      const next = await connection.call((api) => readModelNeed(api, need.entryId));
      setNeed(next);
      if (next.ready) done(true); else setState((current) => ({ ...current, phase: "still-missing" }));
    } catch (error) {
      if (savedKey) setState((current) => ({ ...current, phase: "readiness-failed" }));
      else failed(error);
    }
  };
  const submit = async (event?: FormEvent) => {
    event?.preventDefault();
    if (busy) return;
    if (state.way === "paste") {
      if (state.phase === "readiness-failed") { await lookAgain(true); return; }
      if (key.trim() === "" || need.provider === null) { field.current?.focus(); return; }
      setState((current) => ({ ...current, phase: "checking" }));
      // Refused (422) and unreachable (503, or no network) are the key check's own answers; anything else the server
      // said (a Vertex path that is not a key file is a 400) is shown in its own words, never as "unreachable".
      let check: KeyCheck;
      const pasted = key.trim();
      const provider = need.provider.id;
      if (provider === "futureagi") setKey("");
      // Separate saving from reading so a saved key's failed read can be retried without another POST or secret.
      try { check = await connection.call((api) => giveSessionKey(api, provider, pasted)); }
      catch (error) {
        if (provider === "futureagi") setKey(key);
        failed(error);
        return;
      }
      if (check !== "refused" && !(typeof check !== "string" && check.outcome === "refused")) setKeysRead((count) => count + 1);
      if (check === "kept") {
        setKey("");
        // A successful gateway key save alone never closes this sheet: the entry must freshly report ready.
        if (provider === "futureagi") await lookAgain(true); else done(true);
        return;
      }
      if (check === "refused") setKey("");
      if (typeof check !== "string") {
        if (check.outcome === "not-ready") setNeed(check.need);
        else if (check.outcome === "unreachable") {
          // The typed answer already says how to recover. Do not immediately retry the same refused check.
          setNeed({ ...need, ready: false, setupCommand: check.message, setupNeedsRestart: false });
        }
      }
      setState((current) => afterKeyCheck(current, check));
    } else if (state.way === "other" && state.other !== undefined) {
      setState((current) => ({ ...current, phase: "checking" }));
      const other = state.other;
      try {
        await connection.call((api) => chooseModel(api, need.entryId, other));
        done(true);
      } catch (error) { failed(error); }
    } else await lookAgain();
  };
  // r looks again under "Set it up yourself": anywhere in the sheet but a text field (the radio just picked counts).
  const onKey = (event: KeyboardEvent) => {
    if (event.key === "r" && !event.metaKey && !event.ctrlKey && !event.altKey && !isTyping(event.target) && state.way === "self" && !busy
      && need.setupNeedsRestart !== true) {
      event.preventDefault();
      void lookAgain();
    }
  };
  const pick = (way: Way) => setState((current) => ({ ...current, way, phase: "idle" }));
  // A key's field is masked, with Show; a key file's path (Vertex) is read as it is typed.
  const keyInput = {
    className: "add-model-key", autoComplete: "off", value: key, "data-testid": "add-model-key", "aria-label": need.provider?.keyLabel ?? "API key",
    onChange: (event: ChangeEvent<HTMLInputElement>) => {
      setKey(event.target.value);
      // What the sheet says and offers is about the key kept before, not the one typed now.
      setState((current) => current.phase === "readiness-failed" || (current.phase === "unreachable" && current.problem === undefined)
        ? { ...current, phase: "idle" } : current);
    }
  };
  const line = phaseLine(state.phase, need, state.problem, state.refusedInput === true);
  const actionHint = oneKeyActionHint(need, line);
  return (
    <div className="sheet-backdrop" data-testid="add-model">
      <form ref={sheet} className="sheet add-model" role="dialog" aria-modal="true" aria-labelledby="add-model-title" onSubmit={(event) => void submit(event)}
        onKeyDown={onKey}>
        <h2 id="add-model-title" className="add-model-title">{agent} needs a model</h2>
        <p className="add-model-need">{needLine(agent, need, refused && need.ready)}</p>
        <SheetModelPrice model={need.model} info={connection.info} />
        {usesCredits(need) && <p className="muted" data-testid="add-model-credits">{USES_CREDITS_NOTE}</p>}
        <fieldset className="add-model-ways" disabled={busy}>
          <legend className="sr-only">How Studio gets a model</legend>
          {waysFor(need).map((way) => (
            <div key={way} className="add-model-way" data-way={way}>
              <label className="add-model-choice">
                <input type="radio" name="way" checked={state.way === way} onChange={() => pick(way)} />
                <span>{wayTitle(way, need)}</span>
              </label>
              {way === "paste" && state.way === "paste" && (
                <div className="add-model-detail">
                  {keyFieldType(need) === "text" ? <input ref={field} type="text" spellCheck={false} {...keyInput} /> : <KeyField id="add-model-key" ref={field} {...keyInput} />}
                  <p className="muted">omega dev sets it for this session; it is gone when omega dev stops.</p>
                </div>
              )}
              {way === "other" && state.way === "other" && (
                <div className="add-model-detail add-model-row">
                  <select value={state.other} aria-label="Model" onChange={(event) => setState((current) => ({ ...current, other: event.target.value }))}>
                    {need.alternatives.map((item) => <option key={item.model} value={item.model}>{item.model}  ({item.variable} is set)</option>)}
                  </select>
                  <span className="muted">Every run line says it ran on this model, not as written.</span>
                </div>
              )}
              {way === "self" && state.way === "self" && need.setupCommand !== null && (
                <div className="add-model-detail">{oneKeyProblem(need) !== undefined
                  ? <p>{oneKeyProblem(need)}</p>
                  : <span className="command-line"><code>{need.setupCommand}</code><CopyButton text={need.setupCommand} /></span>}</div>
              )}
            </div>
          ))}
        </fieldset>
        {sources.length > 0 && (
          <section className="add-model-keys" aria-labelledby="add-model-keys-title" data-testid="add-model-keys">
            <h3 id="add-model-keys-title" className="add-model-keys-title">Keys Studio has</h3>
            <ul className="add-model-key-list">
              {sources.map((source) => (
                <li key={source.id} className="add-model-key-source" data-testid="add-model-key-source" data-provider={source.id}>
                  <span className="add-model-key-name">{source.name}</span>
                  <span className="muted">{source.where}</span>
                  {source.session && !busy && !forgetting && (
                    <button type="button" className="link-button" onClick={() => void forget(source)} data-testid="add-model-forget">Forget this key</button>
                  )}
                </li>
              ))}
            </ul>
          </section>
        )}
        {keysLine !== undefined && (
          <p ref={keysLineRef} tabIndex={-1} className={keysLine.problem ? "form-problem" : "muted"} role={keysLine.problem ? "alert" : "status"} data-testid="add-model-keys-line">{keysLine.text}</p>
        )}
        {line !== undefined && <p className={state.phase === "checking" ? "muted" : "form-problem"} role={state.phase === "checking" ? "status" : "alert"} data-testid="add-model-line">{line}</p>}
        {actionHint !== undefined && <p className="muted" data-testid="add-model-action-hint">{actionHint}</p>}
        <div className="add-model-actions">
          <button type="button" className="button" data-variant="secondary" onClick={() => done(false)}>Cancel</button>
          {/* A provider that lists no models, or a network that is away, can never pass the check: the kept key goes on without it. */}
          {state.phase === "unreachable" && state.problem === undefined && (
            <button type="button" className="button" data-variant="secondary" onClick={() => void lookAgain(true)} data-testid="add-model-send-anyway">Send anyway</button>
          )}
          <button type="submit" className="button" data-variant="primary" disabled={busy} data-testid="add-model-continue" ref={continueButton}>
            {state.phase === "readiness-failed" ? "Check again" : "Continue"}
          </button>
        </div>
      </form>
    </div>
  );
}
