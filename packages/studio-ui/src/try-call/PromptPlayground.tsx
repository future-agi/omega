import { useEffect, useId, useMemo, useRef, useState, type ChangeEvent, type ReactElement } from "react";
import { tryRunCall, type StudioCallTryResult } from "@omega/studio-protocol/client";
import { useConnection } from "../connection/ConnectionProvider.js";
import { refusedOnAttempt } from "../connection/caller-may.js";
import { RefusedNote } from "../connection/RefusedNote.js";
import { SafeText } from "../render/SafeText.js";
import {
  buildPlaygroundTryRequest, buildPromptSnapshotJson, compareTryOutputs, diffPromptVariants, extractPromptVariables,
  findMissingVariables, parsePromptSnapshotJson, safeVariableMap, validatePlaygroundOverrides,
  type PlaygroundMode, type PlaygroundOverrides, type PromptLineDiff, type PromptVariant
} from "./prompt-playground.js";
import { plannedWords, resultLine, type TryEdits, type TryOrigin } from "./try-request.js";

export interface PromptPlaygroundProps {
  readonly runId: string; readonly callId: string; readonly nodeId: string; readonly stepName: string;
  readonly origin: TryOrigin; readonly initialEdits: TryEdits; readonly models: readonly string[];
  readonly onBackToTry?: () => void;
}

interface SlotState {
  readonly running: boolean;
  readonly result?: StudioCallTryResult;
  readonly problem?: string;
  readonly refusal?: string;
}

const EMPTY_SLOT: SlotState = { running: false };
const initVariant = (label: string, e: TryEdits): PromptVariant => ({ label, system: e.system, user: e.user });
const initOverrides = (e: TryEdits): PlaygroundOverrides => ({ model: e.model, temperature: e.temperature, maxTokens: "" });

export function PromptPlayground(props: PromptPlaygroundProps): ReactElement {
  const { runId, callId, nodeId, stepName, origin, initialEdits, models } = props;
  const { connection } = useConnection();
  const ids = useId();

  const [mode, setMode] = useState<PlaygroundMode>("single");
  const [overrides, setOverrides] = useState<PlaygroundOverrides>(() => initOverrides(initialEdits));
  const [variantA, setVariantA] = useState<PromptVariant>(() => initVariant("Prompt A", initialEdits));
  const [variantB, setVariantB] = useState<PromptVariant>(() => initVariant("Prompt B", initialEdits));
  const [variables, setVariables] = useState<Record<string, string>>(() => Object.create(null) as Record<string, string>);
  const [slots, setSlots] = useState<{ readonly A: SlotState; readonly B: SlotState }>({ A: EMPTY_SLOT, B: EMPTY_SLOT });
  const [snapshotStatus, setSnapshotStatus] = useState<string | undefined>();
  const [importOpen, setImportOpen] = useState(false);
  const [importText, setImportText] = useState("");
  const [importProblem, setImportProblem] = useState<string | undefined>();
  // The prompts a press on Run held back because a value is missing; what is still missing in them is said until it is filled in.
  const [held, setHeld] = useState<readonly ("A" | "B")[]>([]);
  const root = useRef<HTMLElement>(null);

  useEffect(() => {
    setOverrides(initOverrides(initialEdits));
    setVariantA(initVariant("Prompt A", initialEdits));
    setVariantB(initVariant("Prompt B", initialEdits));
    setVariables(Object.create(null) as Record<string, string>);
    setSlots({ A: EMPTY_SLOT, B: EMPTY_SLOT });
    setSnapshotStatus(undefined);
    setImportProblem(undefined);
    setHeld([]);
  }, [runId, callId]);

  const templates = useMemo(
    () => (mode === "ab" ? [variantA.system, variantA.user, variantB.system, variantB.user] : [variantA.system, variantA.user]),
    [mode, variantA, variantB]
  );
  const extractedVars = useMemo(() => extractPromptVariables(templates), [templates]);
  const missingVars = useMemo(() => findMissingVariables(templates, variables), [templates, variables]);
  const overrideCheck = useMemo(() => validatePlaygroundOverrides(overrides, origin.temperature), [overrides, origin.temperature]);
  const maxTokens = "validated" in overrideCheck ? overrideCheck.validated.maxTokens : undefined;
  const builtA = useMemo(() => buildPlaygroundTryRequest({ origin, prompt: variantA, variables, overrides, tools: initialEdits.tools }), [origin, variantA, variables, overrides, initialEdits.tools]);
  const builtB = useMemo(() => buildPlaygroundTryRequest({ origin, prompt: variantB, variables, overrides, tools: initialEdits.tools }), [origin, variantB, variables, overrides, initialEdits.tools]);
  const variantDiff = useMemo(() => diffPromptVariants(variantA, variantB), [variantA, variantB]);
  const comparison = useMemo(() => (slots.A.result && slots.B.result ? compareTryOutputs(slots.A.result, slots.B.result) : undefined), [slots.A.result, slots.B.result]);

  const runVariant = (which: "A" | "B"): void => {
    const built = which === "A" ? builtA : builtB;
    if (!("request" in built) || slots[which].running) return;
    setSlots((s) => ({ ...s, [which]: { ...s[which], running: true, problem: undefined, refusal: undefined } }));
    connection.call((api) => tryRunCall(api, runId, callId, built.request)).then(
      (result) => setSlots((s) => ({ ...s, [which]: { running: false, result } })),
      (error: unknown) => {
        const refusal = refusedOnAttempt(error, "calls:try", connection.info);
        setSlots((s) => ({ ...s, [which]: { ...s[which], running: false, problem: refusal === undefined ? (error instanceof Error ? error.message : String(error)) : undefined, refusal } }));
      }
    );
  };

  const unsetIn = (which: readonly ("A" | "B")[]) =>
    findMissingVariables(which.flatMap((w) => { const v = w === "A" ? variantA : variantB; return [v.system, v.user]; }), variables);
  const unset = unsetIn(held);
  /** Runs these prompts once every variable in them has a value; else none of them, with the cursor in the first empty value. */
  const run = (...which: readonly ("A" | "B")[]): void => {
    const missing = "problem" in overrideCheck ? [] : unsetIn(which);
    setHeld(missing.length === 0 ? [] : which);
    if (missing.length === 0) { which.forEach(runVariant); return; }
    root.current?.querySelector<HTMLInputElement>(`[data-testid="playground-var-${missing[0]}"]`)?.focus();
  };
  const runAsWritten = () => { setHeld([]); held.forEach(runVariant); };

  const snapshotJson = () => buildPromptSnapshotJson({ source: { runId, callId, nodeId }, mode, overrides, variables, variantA, variantB });

  const copyJson = (): void => {
    const clip = typeof navigator !== "undefined" ? navigator.clipboard : undefined;
    if (clip?.writeText) clip.writeText(snapshotJson()).then(() => setSnapshotStatus("Copied snapshot JSON."), () => setSnapshotStatus("Clipboard unavailable."));
    else setSnapshotStatus("Clipboard unavailable.");
  };

  const downloadJson = (): void => {
    if (typeof Blob === "undefined" || typeof URL === "undefined" || typeof URL.createObjectURL !== "function") { setSnapshotStatus("Download unavailable."); return; }
    const href = URL.createObjectURL(new Blob([snapshotJson()], { type: "application/json" }));
    const a = document.createElement("a");
    a.href = href;
    a.download = `prompt-snapshot-${callId.replace(/[^A-Za-z0-9_.-]/g, "_").slice(0, 64) || "call"}.json`;
    a.click();
    URL.revokeObjectURL(href);
    setSnapshotStatus(`Downloaded ${a.download}.`);
  };

  const applyImport = (raw: string): void => {
    const parsed = parsePromptSnapshotJson(raw);
    if ("problem" in parsed) { setImportProblem(parsed.problem); return; }
    const { snapshot: snap } = parsed;
    setMode(snap.mode); setOverrides(snap.overrides); setVariables(safeVariableMap(snap.variables));
    setVariantA(snap.variantA); setVariantB(snap.variantB);
    setHeld([]); setImportProblem(undefined); setImportOpen(false); setImportText(""); setSnapshotStatus("Loaded prompt snapshot.");
  };

  const onFile = (e: ChangeEvent<HTMLInputElement>): void => {
    const file = e.target.files?.[0];
    if (file) file.text().then(applyImport, () => setImportProblem("Could not read file."));
    e.target.value = "";
  };

  const setVar = (name: string, value: string) => setVariables((curr) => safeVariableMap({ ...curr, [name]: value }));
  const busy = slots.A.running || slots.B.running;
  const ab = mode === "ab";
  const slotList: readonly ("A" | "B")[] = ab ? ["A", "B"] : ["A"];

  return (
    <section ref={root} className="pg-col" data-testid="prompt-playground" aria-label={`Prompt Playground for ${stepName}`}>
      <div className="pg-row">
        <div>
          <h2 className="step-view-title" data-testid="playground-title">Prompt Playground · {stepName}</h2>
          <p className="try-call-note">Variables, overrides, A/B diff, and snapshots. No tools run.</p>
        </div>
        <div className="try-call-mode-tabs" role="tablist" aria-label="Playground mode">
          {(["single", "ab"] as const).map((m) => (
            <button key={m} type="button" role="tab" aria-selected={mode === m} className="text-button try-call-mode-tab"
              onClick={() => { setMode(m); setHeld([]); }} data-testid={`playground-mode-${m}`}>{m === "single" ? "Single" : "A/B Diff"}</button>
          ))}
        </div>
      </div>

      <div className="pg-ov" data-testid="playground-overrides">
        <label className="try-call-field">
          <span className="step-view-label quiet">Model</span>
          <input type="text" list={`${ids}-m`} value={overrides.model} spellCheck={false} onChange={(e) => setOverrides((c) => ({ ...c, model: e.target.value }))} data-testid="playground-model" />
          <datalist id={`${ids}-m`}>{models.map((m) => <option key={m} value={m} />)}</datalist>
        </label>
        <label className="try-call-field">
          <span className="step-view-label quiet">Temperature</span>
          <input type="text" inputMode="decimal" placeholder="default" value={overrides.temperature} onChange={(e) => setOverrides((c) => ({ ...c, temperature: e.target.value }))} data-testid="playground-temperature" />
        </label>
        <label className="try-call-field">
          <span className="step-view-label quiet">maxTokens</span>
          <input type="text" inputMode="numeric" placeholder="none" value={overrides.maxTokens} onChange={(e) => setOverrides((c) => ({ ...c, maxTokens: e.target.value }))} data-testid="playground-max-tokens" />
        </label>
      </div>
      {"problem" in overrideCheck && <p className="form-problem" role="alert" data-testid="playground-override-problem">{overrideCheck.problem}</p>}
      {maxTokens !== undefined && <p className="quiet try-call-line" data-testid="playground-max-tokens-note">The model is not told: the answer's length is only compared with {maxTokens} afterwards.</p>}

      <div className={ab ? "pg-ab" : "pg-col"}>
        <VariantEditor id="a" title={ab ? variantA.label : "Prompt"} variant={variantA} onChange={setVariantA}
          onCopy={ab ? () => setVariantB((c) => ({ ...c, system: variantA.system, user: variantA.user })) : undefined} />
        {ab && <VariantEditor id="b" title={variantB.label} variant={variantB} onChange={setVariantB} />}
      </div>

      <section className="try-call-column pg-box" data-testid="playground-variables">
        <div className="pg-row">
          <h3 className="try-call-column-title">Variables ({extractedVars.length})</h3>
          {missingVars.length > 0 && <span className="quiet" data-testid="playground-missing-vars">Unset: {missingVars.join(", ")}</span>}
        </div>
        {extractedVars.length === 0 ? <p className="quiet try-call-line">Use {"{{var}}"} in prompts.</p> : (
          <table className="pg-vars">
            <thead><tr><th>Variable</th><th>Value</th></tr></thead>
            <tbody>
              {extractedVars.map((name) => (
                <tr key={name} data-testid={`playground-var-row-${name}`}>
                  <td><code>{`{{${name}}}`}</code></td>
                  <td><input type="text" value={Object.hasOwn(variables, name) ? variables[name] : ""} aria-label={`Value for ${name}`}
                    onChange={(e) => setVar(name, e.target.value)} data-testid={`playground-var-${name}`} /></td>
                </tr>
              ))}
            </tbody>
          </table>
        )}
      </section>

      {ab && (
        <section className="try-call-column pg-box" data-testid="playground-diff">
          <div className="pg-row">
            <h3 className="try-call-column-title">Diff (A → B)</h3>
            <span className="quiet" data-testid="playground-diff-summary">
              {variantDiff.hasChanges
                ? `System: +${variantDiff.system.added} / -${variantDiff.system.removed} · User: +${variantDiff.user.added} / -${variantDiff.user.removed}`
                : "Prompts A and B are identical."}
            </span>
          </div>
          {variantDiff.hasChanges && (
            <div className="pg-col">
              {!variantDiff.system.equal && <DiffBlock title="System" diff={variantDiff.system} testId="playground-diff-system" />}
              {!variantDiff.user.equal && <DiffBlock title="User" diff={variantDiff.user} testId="playground-diff-user" />}
            </div>
          )}
        </section>
      )}

      <div className="try-call-run" data-testid="playground-actions">
        {ab ? (
          <>
            <button type="button" className="button" data-variant="primary" aria-busy={busy} onClick={() => run("A", "B")} data-testid="playground-run-both">{busy ? "Running…" : "Run A & B"}</button>
            <button type="button" className="button" data-variant="secondary" aria-busy={slots.A.running} onClick={() => run("A")} data-testid="playground-run-a">Run A</button>
            <button type="button" className="button" data-variant="secondary" aria-busy={slots.B.running} onClick={() => run("B")} data-testid="playground-run-b">Run B</button>
          </>
        ) : (
          <button type="button" className="button" data-variant="primary" aria-busy={slots.A.running} onClick={() => run("A")} data-testid="playground-run-a">{slots.A.running ? "Running…" : "Run"}</button>
        )}
        {unset.length > 0 && <span className="form-problem" role="alert" data-testid="playground-unset">Nothing was sent: give {unset.join(", ")} a value first. <button type="button" className="text-button"
          onClick={runAsWritten} data-testid="playground-run-as-written">Send with the braces</button></span>}
        {!("problem" in overrideCheck) && slotList.map((w) => {
          const b = w === "A" ? builtA : builtB;
          return "problem" in b ? <span key={w} className="form-problem" role="alert" data-testid={`playground-problem-${w.toLowerCase()}`}>{b.problem}</span> : null;
        })}
      </div>

      {slotList.some((w) => slots[w].problem || slots[w].refusal) && (
        <div className="pg-col">
          {slotList.map((w) => {
            const sl = slots[w], k = w.toLowerCase();
            return (
              <div key={w}>
                {sl.problem && <p className="problem" role="alert" data-testid={`playground-run-error-${k}`}>{sl.problem}</p>}
                {sl.refusal && <span role="alert" data-testid={`playground-refused-${k}`}><RefusedNote reason={sl.refusal} /></span>}
              </div>
            );
          })}
        </div>
      )}

      {comparison && ab && (
        <div className="pg-cmp" data-testid="playground-comparison" role="status">
          <strong>A vs B:</strong> {[comparison.latencySummary, comparison.tokenSummary, comparison.costSummary, comparison.replyDiff.equal ? "identical replies" : `reply diff +${comparison.replyDiff.added} / -${comparison.replyDiff.removed} lines`].filter(Boolean).join(" · ")}
        </div>
      )}

      {slotList.some((w) => slots[w].result) && (
        <div className="try-call-columns" data-testid="playground-outputs">
          {slotList.map((w) => slots[w].result ? (
            <OutputCard key={w} label={ab ? (w === "A" ? variantA.label : variantB.label) : "Result"} result={slots[w].result!}
              maxTokens={maxTokens} testId={`playground-output-${w.toLowerCase()}`} budgetTestId={`playground-budget-${w.toLowerCase()}`} />
          ) : null)}
        </div>
      )}

      <section className="try-call-column pg-box" data-testid="playground-snapshot">
        <div className="pg-row">
          <h3 className="try-call-column-title">Snapshot JSON</h3>
          <div className="try-call-mode-tabs">
            <button type="button" className="text-button" onClick={copyJson} data-testid="playground-copy-json">Copy JSON</button>
            <button type="button" className="text-button" onClick={downloadJson} data-testid="playground-download-json">Download JSON</button>
            <button type="button" className="text-button" onClick={() => { setImportOpen((o) => !o); setImportProblem(undefined); }} data-testid="playground-import-toggle">
              {importOpen ? "Close" : "Import JSON"}
            </button>
          </div>
        </div>
        {snapshotStatus && <p className="quiet try-call-line" role="status" data-testid="playground-snapshot-status">{snapshotStatus}</p>}
        {importOpen && (
          <div className="pg-col" data-testid="playground-import-box">
            <textarea rows={4} value={importText} onChange={(e) => setImportText(e.target.value)} data-testid="playground-import-input" />
            <div className="try-call-mode-tabs">
              <button type="button" className="button" data-variant="secondary" onClick={() => applyImport(importText)} data-testid="playground-import-apply">Load</button>
              <input type="file" accept=".json,application/json" aria-label="Import JSON file" onChange={onFile} data-testid="playground-import-file" />
            </div>
            {importProblem && <p className="form-problem" role="alert" data-testid="playground-import-problem">{importProblem}</p>}
          </div>
        )}
      </section>
    </section>
  );
}

function VariantEditor({ id, title, variant, onChange, onCopy }: {
  readonly id: "a" | "b"; readonly title: string; readonly variant: PromptVariant;
  readonly onChange: (next: PromptVariant) => void; readonly onCopy?: (() => void) | undefined;
}): ReactElement {
  return (
    <div className="try-call-column" data-testid={`playground-variant-${id}`}>
      <div className="pg-row">
        <h3 className="try-call-column-title">{title}</h3>
        {onCopy && <button type="button" className="text-button" data-testid="playground-copy-a-to-b" onClick={onCopy}>Copy A → B</button>}
      </div>
      {(["system", "user"] as const).map((field) => (
        <label key={field} className="try-call-field">
          <span className="step-view-label quiet">{field === "system" ? "System" : "User"}</span>
          <textarea rows={field === "system" ? 4 : 3} value={variant[field]} onChange={(e) => onChange({ ...variant, [field]: e.target.value })} data-testid={`playground-${id}-${field}`} />
        </label>
      ))}
    </div>
  );
}

function DiffBlock({ title, diff, testId }: { readonly title: string; readonly diff: PromptLineDiff; readonly testId: string }): ReactElement {
  return (
    <div data-testid={testId}>
      <p className="step-view-label quiet">{title} (+{diff.added} / -{diff.removed})</p>
      <div className="pg-diff" role="region" aria-label={`${title} diff`}>
        {diff.lines.map((line, i) => (
          <div key={i} className="pg-dl" data-kind={line.kind}>
            <span className="pg-dn">{line.lineA ?? ""}</span>
            <span className="pg-dn">{line.lineB ?? ""}</span>
            <span>{line.kind === "added" ? "+" : line.kind === "removed" ? "-" : " "}</span>
            <span>{line.text}</span>
          </div>
        ))}
      </div>
    </div>
  );
}

function OutputCard({ label, result, maxTokens, testId, budgetTestId }: {
  readonly label: string; readonly result: StudioCallTryResult; readonly maxTokens: number | undefined; readonly testId: string; readonly budgetTestId: string;
}): ReactElement {
  const planned = result.plannedToolCalls.map(plannedWords);
  const out = result.usage?.outputTokens ?? null;
  const note = maxTokens !== undefined && out !== null
    ? out > maxTokens ? `output ${out} tokens (exceeds ${maxTokens} maxTokens target)` : `output ${out} / ${maxTokens} maxTokens target`
    : undefined;
  return (
    <article className="try-call-column" data-testid={testId}>
      <h3 className="try-call-column-title">{label}</h3>
      <p className="quiet try-call-line">{result.model} · {resultLine(result)}</p>
      {note && <p className="quiet try-call-line" data-testid={budgetTestId}>{note}</p>}
      {result.reply !== "" ? <SafeText value={result.reply} /> : <p className="muted">No text.</p>}
      {planned.length > 0 && <ul className="try-call-planned" data-testid={`${testId}-planned`}>{planned.map((p, i) => <li key={i}>{p}</li>)}</ul>}
    </article>
  );
}

export default PromptPlayground;
