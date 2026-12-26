import { Box, Text, useStdout, type Key } from "ink";
import { useMemo, useRef, useState } from "react";
import type { TuiModelOption, WithTheme } from "../types.js";
import { modelRowsForVendor, isCustomModelEntry, type ModelCatalogRow } from "../model-catalog.js";
import { parseMouseEvent } from "../mouse.js";
import { useLiveState } from "../live-state.js";
import { isListKey, usePickerInput, type PickerKeyOutcome } from "../picker-input.js";
import { sanitizeStrayPromptText } from "../terminal-input.js";
import { consentShortcutsArmed } from "../consent-gesture.js"; import { notYet } from "./approval-keys.js";
import { asAnswerKey, wasPressedAgain } from "../terminal-input-guard.js";
import { assessModelSwitchCost, type ModelSwitchCostAssessment } from "../model-switch-action.js";
import type { ModelRateTable, UsageVolume } from "../../model-cost.js";

import { textRowCount } from "../live-viewport.js";
import { usePromptClock } from "./use-shown-ms.js";
import { ChoiceHint, markOf } from "./choice-hint.js";
import { OWN_ADDRESS } from "../auth-menu-offers.js";
import { modelPickerDetail, modelPickerRowBudget, modelPickerWindow } from "./model-picker-window.js";

interface PickerKey {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  /** Ink reports Ctrl-C as `c` + ctrl: it cancels, and no other chord is a picker key. */
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type PickerAction =
  | { readonly kind: "select"; readonly index: number }
  | { readonly kind: "move"; readonly delta: -1 | 1 }
  | { readonly kind: "cancel" }
  | { readonly kind: "noop" };

/**
 * Pure key dispatch for the model picker — exported for deterministic testing of
 * the keystroke matrix without a fake stdin. Digits 1-9 quick-pick the n-th row;
 * Enter selects the highlighted row; arrows (and vim `j`/`k`) move within bounds; Esc cancels.
 * (`j`/`k` are safe here: the model list's `/` filter intercepts printable characters before this
 * machine ever sees them, as the session picker does.)
 */
export function modelPickerAction(ch: string, key: PickerKey, sel: number, count: number): PickerAction {
  if (key.escape || (key.ctrl === true && ch === "c")) {
    return { kind: "cancel" };
  }
  if (key.ctrl === true || key.meta === true) {
    return { kind: "noop" };
  }

  // One digit is a quick-pick; `2.5-pro` in one read is text.
  const digit = /^\d$/u.test(ch) ? Number(ch) : 0;
  if (digit >= 1 && digit <= Math.min(count, 9)) {
    return { kind: "select", index: digit - 1 };
  }

  if (key.return) {
    return count > 0 ? { kind: "select", index: sel } : { kind: "noop" };
  }

  if ((key.upArrow || ch === "k") && sel > 0) {
    return { kind: "move", delta: -1 };
  }

  if ((key.downArrow || ch === "j") && sel < count - 1) {
    return { kind: "move", delta: 1 };
  }

  return { kind: "noop" };
}

export type ExpensiveConfirmAction = "accept" | "cheaper" | "cancel" | "noop";

/** Pure key dispatch for the one-key actions on the expensive-model confirmation card. */
export function expensiveConfirmAction(
  ch: string,
  key: PickerKey,
  armed: boolean,
  hasCheaper: boolean
): ExpensiveConfirmAction {
  if (key.escape === true) { return "cancel"; }
  if (key.ctrl === true && ch === "c") { return "cancel"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  // Enter picked the row that opened this card; a held or doubled Enter must not also accept it.
  if (key.return === true) { return armed ? "accept" : "noop"; }
  if (ch === "n" || ch === "N") { return "cancel"; }
  if (armed && (ch === "y" || ch === "Y")) { return "accept"; }
  if (armed && hasCheaper && (ch === "c" || ch === "C")) { return "cheaper"; }
  return "noop";
}

/**
 * the rows a model-list filter keeps: a case-insensitive substring match on the model id.
 * The custom-id row always stays, so an id the catalog lacks can still be typed. No filter = every row.
 */
export function filterModelRows<T extends { readonly id: string; readonly custom?: boolean }>(rows: readonly T[], filter: string | undefined): readonly T[] {
  const needle = (filter ?? "").trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter((row) => row.custom === true || row.id.toLowerCase().includes(needle));
}

/** The rows a provider-list filter keeps: match the human label, vendor id, or default model. */
export function filterProviderRows(rows: readonly TuiModelOption[], filter: string | undefined): readonly TuiModelOption[] {
  const needle = (filter ?? "").trim().toLowerCase();
  if (needle.length === 0) return rows;
  return rows.filter((row) => [row.label, row.vendor, row.defaultModel].some((value) => value.toLowerCase().includes(needle)));
}

/** Keep pasted text useful as a filter while dropping terminal bracketed-paste markers and controls. */
export function filterInputText(ch: string): string {
  // Preserve ordinary keystrokes exactly; the sanitiser is for chunks that can carry terminal bytes.
  if (!/[\x00-\x1f\x7f-\x9f\x1b]|\[20[01]~/u.test(ch)) return ch;
  return sanitizeStrayPromptText(ch)?.replace(/[\r\n\t]/g, "") ?? "";
}

export interface ModelPickerRowProps extends WithTheme {
  readonly option: TuiModelOption;
  readonly index: number;
  readonly active: boolean;
  /** Show the 1-9 quick-pick prefix (off inside the wizard's denser layout). */
  readonly showNumber?: boolean;
  /** Tag this row as the recommended default (the best already-configured provider). */
  readonly recommended?: boolean;
  /** A windowed picker gives each entry exactly one terminal row. */
  readonly singleLine?: boolean;
}

/**
 * One presentational row of the model list. Exported so the onboarding wizard can
 * render the same visual without mounting a second `useInput` owner. `●` = a
 * configured vendor with its default model (+ via), `○` = needs a credential.
 */
export function ModelPickerRow({ theme, option, index, active, showNumber = true, recommended = false, singleLine = false }: ModelPickerRowProps) {
  // A keyless LOCAL vendor (via "local") needs no credential — it is selectable but its server may not
  // be running, so it reads as a hollow marker with a "no key needed · needs the server running" hint
  // rather than the "needs KEY" warning shown for unconfigured cloud vendors. Once the TUI has asked the
  // server (TUI-B06), the row says what it found: "running · 2 models" or "not running: start it with …".
  const isLocal = !option.configured && option.via === "local";
  const marker = option.configured ? "●" : "○";
  const markerColor = option.configured ? theme.success : isLocal ? theme.muted : theme.dim;
  const detail = modelPickerDetail(option);
  const detailColor = option.ended !== undefined ? theme.warn : option.configured ? theme.muted : isLocal ? theme.muted : theme.warn;
  const pointer = markOf(active);
  const num = showNumber ? `${index + 1}. ` : "";

  return (
    <Text wrap={singleLine ? "truncate-end" : "wrap"}>
      <Text color={active ? theme.accentBright : theme.dim}>{pointer}</Text>
      <Text color={markerColor}>{`${marker} `}</Text>
      <Text color={active ? theme.accentBright : theme.text} bold={active} inverse={active}>{`${num}${option.label}`}</Text>
      <Text color={detailColor}>{`  ${detail}`}</Text>
      {recommended ? <Text color={theme.accent}>{"  ★ recommended"}</Text> : null}
    </Text>
  );
}

export interface ModelPickerProps extends WithTheme {
  readonly options: readonly TuiModelOption[];
  /** Total card rows; omitted derives the budget from the terminal height. */
  readonly maxRows?: number;
  readonly currentVendor?: string;
  readonly currentModel?: string;
  readonly onSelect: (vendor: string) => void;
  /**
   * When provided, the picker is TWO-LEVEL: Enter on a vendor opens its model list; Enter on a model
   * calls this with (vendor, modelId). Without it, the picker stays single-level (Enter → onSelect).
   */
  readonly onSelectModel?: (vendor: string, modelId: string) => void;
  /**
   * When provided, the picker shows a final "Connect another provider" row (Hermes-style): selecting it opens
   * the login menu, so a user can add a provider (or, with none configured, connect a first one) without leaving chat.
   */
  readonly onLogin?: () => void;
  /** Asks for the address of a service that is in no list. */
  readonly onOwnAddress?: () => void;
  readonly autoModel?: boolean;
  readonly onSelectAuto?: () => void;
  /**
   * When provided, the vendor list shows a "Refresh the list" row (before the login row): selecting it
   * calls this, the picker stays open and says "refreshing…", and the one-line outcome it resolves to is shown
   * under the list. The model lists read the refreshed catalog when they next render.
   */
  readonly onRefresh?: () => Promise<string>;
  readonly onCancel?: () => void;
  /**
   * F31 — Enter (or a click / quick-pick) on the model that is ALREADY current. The list opens with its
   * highlight there, so this is what a confirm-on-open means: keep it. It never reaches `onSelectModel`
   * (a rebind is not free and the switch path saves the choice for the project) and never opens the
   * expensive-pick confirm. Absent → the picker just closes via `onCancel`.
   */
  readonly onKeep?: (vendor: string, modelId: string) => void;
  /**
   * W3-10 — the operator's OWN metered token volume (last-7-day slice). When provided, each model row
   * shows a projected `≈ $/day` and an expensive pick asks to confirm with a did-you-mean cheaper
   * model. Absent → the picker behaves exactly as before (no cost column, no confirm) — we never quote
   * list prices, only your meter.
   */
  readonly usageVolume?: UsageVolume;
  /** Injectable rate table (defaults to the cli mirror of the billing table); for tests + the ratified table. */
  readonly modelRates?: ModelRateTable;
  /** Environment used to resolve managed model policy (injectable for tests). */
  readonly env?: NodeJS.ProcessEnv;
}

/** Level-2 confirm state for an expensive model pick (W3-10). */
interface ExpensiveConfirm {
  readonly modelId: string;
  readonly assessment: ModelSwitchCostAssessment;
}

/** What stands below the companies: each is a line like theirs. `a` and `/` still do the first two at once. */
type LastLine = "auto" | "search" | "refresh" | "login" | "address";

/** From this many lines on, a list has a line that searches it. */
const SEARCHED_FROM = 10;

/** One line of the list that is no company and no model. */
function PlainLine({ theme, active, words }: WithTheme & { readonly active: boolean; readonly words: string }) {
  return (
    <Text wrap="truncate-end" color={active ? theme.accentBright : theme.text} bold={active}>{`${markOf(active)}${words}`}</Text>
  );
}

/**
 * A bordered, arrow-navigable model picker. Single-level (vendor → onSelect) by default; TWO-LEVEL when
 * `onSelectModel` is given — vendor list → that vendor's model list (M1). 1-9 quick-pick, Enter advances/
 * selects, Esc backs out / cancels. One `useInput` owner across both levels (no competing handlers).
 */
export function ModelPicker({ theme, options: given, currentVendor, currentModel, autoModel, onSelect, onSelectModel, onSelectAuto, onLogin, onOwnAddress, onRefresh, onCancel, onKeep, usageVolume, modelRates, env, maxRows }: ModelPickerProps) {
  const { stdout } = useStdout();
  // What is connected when the list opens stands first, the rest as it came. A company that answers later keeps its place: no line moves
  // under the mark.
  const first = useRef<ReadonlySet<string> | undefined>(undefined);
  first.current ??= new Set(given.filter((option) => option.configured && option.vendor !== "echo").map((option) => option.vendor));
  const isFirst = first.current;
  const options = useMemo(() => [...given.filter(({ vendor }) => isFirst.has(vendor)), ...given.filter(({ vendor }) => !isFirst.has(vendor))], [given, isFirst]);
  const budget = maxRows ?? modelPickerRowBudget(stdout?.rows);
  const initial = Math.max(0, options.findIndex((o) => o.vendor === currentVendor));
  // F31 — whether `vendor`'s row `modelId` is the model this session runs now: the `● current` row, the
  // row its list opens on, and the row whose Enter is a keep. When `currentVendor` names none of the
  // listed vendors (a controller that reports only a provider id), the model id alone decides.
  const currentVendorKnown = currentVendor !== undefined && options.some((o) => o.vendor === currentVendor);
  const isCurrentModel = (vendor: string, modelId: string): boolean =>
    currentModel !== undefined && modelId === currentModel && (!currentVendorKnown || vendor === currentVendor);
  // What a key changes has a live copy: Enter can come before the screen shows what was typed.
  const [sel, setSel, liveSel] = useLiveState(initial);
  // These lines sit right AFTER the provider list, those from before first, so that their digits stay. While a name is searched only those
  // that help with it stay.
  const lastLinesFor = (searching: boolean): readonly LastLine[] => [
    ...(onRefresh !== undefined ? ["refresh" as const] : []),
    ...(onLogin !== undefined ? ["login" as const] : []),
    ...(onOwnAddress !== undefined && !searching ? ["address" as const] : []),
    ...(options.length >= SEARCHED_FROM && !searching ? ["search" as const] : []),
    ...(onSelectAuto !== undefined && !searching ? ["auto" as const] : []),
  ];
  const wordsOf = (line: LastLine): string => line === "auto"
    ? autoModel === true ? "Choose the model myself again" : "Let Omega choose the model each time"
    : line === "search" ? "Search by name" : line === "refresh" ? "Refresh the list" : line === "address" ? OWN_ADDRESS : connectProviderRowLabel(options);
  // The refresh row's state: undefined until used, then "refreshing…" and the outcome's first line.
  const [refreshNote, setRefreshNote] = useState<string | undefined>(undefined);
  const [refreshing, setRefreshing, liveRefreshing] = useLiveState(false);
  const [vendorForModels, setVendorForModels, liveVendorForModels] = useLiveState<TuiModelOption | undefined>(undefined);
  const [modelSel, setModelSel, liveModelSel] = useLiveState(0);
  const [confirm, setConfirm, liveConfirm] = useLiveState<ExpensiveConfirm | undefined>(undefined);
  const [answerSel, setAnswerSel, liveAnswerSel] = useLiveState(0);
  const clock = usePromptClock(confirm === undefined ? undefined : `expensive ${confirm.modelId}`);
  /** Why the last key did not answer that question. */
  const [tooEarly, setTooEarly] = useState<string | undefined>(undefined);
  // `/` opens a type-to-filter over the active list (undefined = not filtering), so a large catalog stays
  // reachable without scrolling through all of it. The same state is reused at both picker levels.
  const [modelFilter, setModelFilter, liveModelFilter] = useLiveState<string | undefined>(undefined);
  const providerFilter = vendorForModels === undefined ? modelFilter : undefined;
  const providerRows = filterProviderRows(options, providerFilter);
  const lastLines = lastLinesFor(providerFilter !== undefined);
  const level1Count = providerRows.length + lastLines.length;

  // Catalog and pricing reads are synchronous and can be large (OpenRouter alone has hundreds of
  // rows). Keep them stable across keyboard/render churn so multiple concurrent TUI windows do not
  // repeatedly reload the registry while a picker is open.
  const allModelRows = useMemo(() => vendorForModels === undefined
    ? []
    : modelRowsForVendor(vendorForModels.vendor, vendorForModels.defaultModel, usageVolume, modelRates, vendorForModels.authMode, env, vendorForModels.configured),
  [vendorForModels, usageVolume, modelRates, env]);
  const modelRows = filterModelRows(allModelRows, modelFilter);
  const catalogCount = allModelRows.filter((r) => !r.custom).length;
  const shownCount = modelRows.filter((r) => !r.custom).length;
  const models = modelRows.map((r) => r.id);
  const anyProvisional = modelRows.some((r) => r.cost?.provisional === true);
  // Borders (2), heading (1), gaps (2), keys (1), plus pinned login / cost note.
  const width = Math.max(1, (stdout?.columns ?? 80) - 4); // borders and horizontal padding
  const vendorRows = providerRows.reduce((sum, option, i) =>
    sum + textRowCount(`  ${option.configured ? "●" : "○"} ${i + 1}. ${option.label}  ${modelPickerDetail(option)}`, width), 0);
  const naturalModelRows = modelRows.reduce((sum, row, i) => sum + textRowCount(
    `    ${i + 1}. ${row.id}${row.cost ? `  ${row.cost.label}` : ""}${modelRowNote(row, usageVolume !== undefined)}${vendorForModels && isCurrentModel(vendorForModels.vendor, row.id) ? "  ● current" : ""}`, width), 0);
  // Refresh/login are pinned below the provider window. When one is highlighted, anchor the provider
  // window at the last provider instead of letting the out-of-range trailing index hide that provider.
  const providerWindowSelection = Math.min(sel, Math.max(0, providerRows.length - 1));
  const vendors = modelPickerWindow(providerRows.length, providerWindowSelection, budget, 6 + lastLines.length + (providerFilter !== undefined ? 1 : 0) + (refreshNote !== undefined ? 1 : 0), vendorRows);
  const searchLine = modelFilter === undefined && models.length >= SEARCHED_FROM; // stands below the models, as the line after the last
  const modelWindow = modelPickerWindow(models.length, Math.min(modelSel, Math.max(0, models.length - 1)), budget, 6 + (searchLine || modelFilter !== undefined ? 1 : 0) + (anyProvisional ? 1 : 0), naturalModelRows);

  /**
   * Open `picked`'s model list with the highlight on the current model (F31), so Enter-on-open keeps it.
   * Another vendor's list, or a current model the list does not carry, opens on row 1 as before.
   */
  function openVendor(picked: TuiModelOption): "drop" {
    const rows = modelRowsForVendor(picked.vendor, picked.defaultModel, usageVolume, modelRates, picked.authMode, env, picked.configured);
    setVendorForModels(picked);
    setModelFilter(undefined);
    setModelSel(Math.max(0, rows.findIndex((row) => isCurrentModel(picked.vendor, row.id))));
    setConfirm(undefined);
    return "drop"; // an Enter in the same read came before the model list was on screen
  }

  /** Run the refresh row: one refresh at a time, the picker stays open and shows the outcome's first line. */
  function runRefresh(): void {
    if (onRefresh === undefined || liveRefreshing()) { return; }
    setRefreshing(true);
    setRefreshNote("refreshing the model list…");
    void onRefresh()
      .then((text) => { setRefreshNote(text.split("\n")[0] ?? text); })
      .catch(() => { setRefreshNote("model list refresh failed: kept the previous list."); })
      .finally(() => { setRefreshing(false); });
  }

  /**
   * Route a level-2 pick: the CURRENT model is a keep (F31 — never a switch, never a cost confirm); an
   * expensive model opens the confirm; everything else switches immediately.
   */
  function pickModel(vendor: string, modelId: string, allModelRows: readonly ModelCatalogRow[]): PickerKeyOutcome {
    const row = allModelRows.find((candidate) => candidate.id === modelId);
    // A row missing from the account's model list is labelled, not blocked: the list can be stale or
    // name a dated release of an alias, and the provider's own error explains a real refusal.
    if (row?.managedPolicyReason !== undefined) return "drop";
    if (isCurrentModel(vendor, modelId)) {
      if (onKeep !== undefined) { onKeep(vendor, modelId); } else { onCancel?.(); }
      return "closed";
    }
    if (isCustomModelEntry(modelId)) { onSelectModel?.(vendor, modelId); return "closed"; }
    const assessment = assessModelSwitchCost({
      targetModelId: modelId,
      currentModelId: currentModel,
      volume: usageVolume,
      // The whole catalog, not just the rows an active `/` filter shows, so the cheaper suggestion
      // can name a model the filter hides.
      candidates: allModelRows.map((r) => r.id).filter((m) => !isCustomModelEntry(m)),
      rates: modelRates
    });
    if (assessment.expensive) {
      setAnswerSel(0);
      setConfirm({ modelId, assessment });
      return "drop";
    }
    onSelectModel?.(vendor, modelId);
    return "closed";
  }

  /** Take a line below the companies. */
  function takeLast(line: LastLine | undefined): PickerKeyOutcome | void {
    if (line === "search") { setModelFilter(""); setSel(0); }
    if (line === "refresh") { runRefresh(); }
    if (line === "auto") { onSelectAuto?.(); return "closed"; }
    if (line === "login") { onLogin?.(); return "closed"; }
    if (line === "address") { onOwnAddress?.(); return "closed"; }
  }

  const paintedModels = { vendor: vendorForModels, rows: allModelRows };

  usePickerInput((ch, key, pasted) => {
    const confirm = liveConfirm();
    const vendorForModels = liveVendorForModels();
    const modelFilter = liveModelFilter();
    const sel = liveSel();
    const modelSel = liveModelSel();
    // The rows these make: what the screen shows once it has caught up with the keys.
    const providerFilter = vendorForModels === undefined ? modelFilter : undefined;
    const providerRows = filterProviderRows(options, providerFilter);
    const lastLines = lastLinesFor(providerFilter !== undefined);
    const level1Count = providerRows.length + lastLines.length;
    const allModelRows = vendorForModels === undefined
      ? []
      : vendorForModels === paintedModels.vendor
        ? paintedModels.rows
        : modelRowsForVendor(vendorForModels.vendor, vendorForModels.defaultModel, usageVolume, modelRates, vendorForModels.authMode, env, vendorForModels.configured);
    const models = filterModelRows(allModelRows, modelFilter).map((row) => row.id);
    const modelLines = models.length + (modelFilter === undefined && models.length >= SEARCHED_FROM ? 1 : 0);
    if (pasted) {
      if (confirm !== undefined || modelFilter === undefined) { return; }
      setModelFilter(modelFilter + filterInputText(ch));
      if (vendorForModels !== undefined) { setModelSel(0); } else { setSel(0); }
      return;
    }
    // Ctrl-C leaves the picker from ANY level — including the expensive-pick confirm, where a bare
    // `c` means "take the cheaper model" and Ctrl-C (Ink: `c` + ctrl) used to do exactly that.
    if (key.ctrl && ch === "c") { onCancel?.(); return "closed"; }
    // W4-03 — mouse: the wheel moves the highlight at the ACTIVE level (vendor list or model list),
    // a left-click opens the highlighted row exactly as Enter would. Handled FIRST so the raw SGR
    // sequence never leaks into the key machine below. The expensive-pick confirm stays keyboard-only.
    const mouse = parseMouseEvent(ch);
    if (mouse !== undefined) {
      if (confirm !== undefined) { return; }
      if (mouse.kind === "wheel-up" || mouse.kind === "wheel-down") {
        const delta = mouse.kind === "wheel-down" ? 1 : -1;
        if (vendorForModels !== undefined) {
          setModelSel((s) => Math.min(Math.max(0, s + delta), modelLines - 1));
        } else {
          setSel((s) => Math.min(Math.max(0, s + delta), level1Count - 1));
        }
      } else if (mouse.kind === "click" && mouse.button === "left") {
        if (vendorForModels !== undefined) {
          const picked = models[modelSel];
          if (picked !== undefined) { return pickModel(vendorForModels.vendor, picked, allModelRows); }
          if (modelSel < modelLines) { setModelFilter(""); setModelSel(0); }
        } else if (sel >= providerRows.length) {
          return takeLast(lastLines[sel - providerRows.length]);
        } else {
          const picked = providerRows[sel];
          if (picked) {
            if (onSelectModel !== undefined && picked.waiting !== true) { return openVendor(picked); }
            onSelect(picked.vendor);
            return "closed";
          }
        }
      }
      return;
    }
    if (confirm !== undefined && vendorForModels !== undefined) {
      // Expensive-pick confirm: Enter is explicit; one-key shortcuts wait for the card to settle so a
      // key that arrived with the picker cannot switch models accidentally.
      const armed = consentShortcutsArmed({ shownMs: clock.shownMs(), keyHeld: clock.keyHeld(), again: wasPressedAgain() });
      const answers = expensiveAnswers(confirm);
      if (key.upArrow || key.downArrow) {
        setAnswerSel((s) => Math.min(Math.max(0, s + (key.downArrow ? 1 : -1)), answers.length - 1));
        return;
      }
      const said = expensiveConfirmAction(ch, asAnswerKey(key, ch), armed, confirm.assessment.cheaper !== undefined);
      const action = said === "accept" && key.return ? answers[liveAnswerSel()]![0] : said; // Enter takes the marked line
      const wouldCount = expensiveConfirmAction(ch, asAnswerKey(key, ch), true, confirm.assessment.cheaper !== undefined) !== "noop";
      setTooEarly(action === "noop" && wouldCount ? notYet(asAnswerKey(key, ch).return === true ? "Enter" : ch, clock.shownMs()) : undefined);
      if (action === "cancel") { setConfirm(undefined); return; }
      if (action === "accept") {
        onSelectModel?.(vendorForModels.vendor, confirm.modelId);
        setConfirm(undefined);
        return "closed";
      }
      if (action === "cheaper" && confirm.assessment.cheaper !== undefined) {
        onSelectModel?.(vendorForModels.vendor, confirm.assessment.cheaper.modelId);
        setConfirm(undefined);
        return "closed";
      }
      return;
    }
    if (vendorForModels !== undefined) {
      // Level 2 — model list for the chosen vendor.
      if (modelFilter !== undefined) {
        // Filter mode: printable characters edit the query; arrows / Enter still drive the list;
        // Esc clears the filter (a second Esc backs out to the vendor list).
        if (key.escape) { setModelFilter(undefined); setModelSel(0); return; }
        if (key.ctrl && ch.toLowerCase() === "u") { setModelFilter(""); setModelSel(0); return; }
        if (key.backspace || key.delete) { setModelFilter(modelFilter.slice(0, -1)); setModelSel(0); return; }
        if (!key.return && !key.upArrow && !key.downArrow && !key.ctrl && !key.meta && !key.tab && ch.length > 0) {
          setModelFilter(modelFilter + filterInputText(ch));
          setModelSel(0);
          return;
        }
        if (key.return) {
          const picked = models[modelSel];
          if (picked !== undefined) { return pickModel(vendorForModels.vendor, picked, allModelRows); }
          return;
        }
        if (key.upArrow) { setModelSel((s) => Math.max(0, s - 1)); return; }
        if (key.downArrow) { setModelSel((s) => Math.min(Math.max(0, models.length - 1), s + 1)); return; }
        return;
      }
      if (ch === "/" && !key.ctrl && !key.meta) { setModelFilter(""); setModelSel(0); return; }
      const action = modelPickerAction(ch, key, modelSel, modelLines);
      if (action.kind === "select") {
        const picked = models[action.index];
        if (picked !== undefined) { return pickModel(vendorForModels.vendor, picked, allModelRows); }
        setModelFilter(""); // the line below the models
        setModelSel(0);
      } else if (action.kind === "move") {
        setModelSel((s) => Math.min(Math.max(0, s + action.delta), modelLines - 1));
      } else if (action.kind === "cancel") {
        setVendorForModels(undefined); // back to the vendor list
      } else if (!isListKey(ch)) {
        return "drop"; // typed text is not for this list, and neither is the Enter that ends it
      }
      return;
    }
    // Level 1 — provider list (+ optional trailing refresh/login rows).
    if (providerFilter !== undefined) {
      // Filter mode keeps the same navigation semantics as the model list. Esc clears the query first;
      // a second Esc, after the next render, reaches the normal picker cancel path.
      if (key.escape) { setModelFilter(undefined); setSel(0); return; }
      if (key.ctrl && ch.toLowerCase() === "u") { setModelFilter(""); setSel(0); return; }
      if (key.backspace || key.delete) { setModelFilter(providerFilter.slice(0, -1)); setSel(0); return; }
      if (key.return) {
        if (sel >= providerRows.length) { return takeLast(lastLines[sel - providerRows.length]); }
        const picked = providerRows[sel];
        if (picked) {
          if (onSelectModel !== undefined) { return openVendor(picked); }
          onSelect(picked.vendor);
          return "closed";
        }
        return;
      }
      if (key.upArrow) { setSel((s) => Math.max(0, s - 1)); return; }
      if (key.downArrow) { setSel((s) => Math.min(Math.max(0, level1Count - 1), s + 1)); return; }
      if (!key.ctrl && !key.meta && !key.tab) {
        const text = filterInputText(ch);
        if (text.length > 0) { setModelFilter(providerFilter + text); setSel(0); }
      }
      return;
    }
    if (ch === "/" && !key.ctrl && !key.meta) { setModelFilter(""); setSel(0); return; }
    if (onSelectAuto !== undefined && !key.ctrl && !key.meta && ch.toLowerCase() === "a") {
      onSelectAuto();
      return "closed";
    }
    const action = modelPickerAction(ch, key, sel, level1Count);
    if (action.kind === "select") {
      if (action.index >= providerRows.length) { return takeLast(lastLines[action.index - providerRows.length]); }
      const picked = providerRows[action.index];
      if (picked) {
        if (onSelectModel !== undefined && picked.waiting !== true) { return openVendor(picked); }
        onSelect(picked.vendor);
        return "closed";
      }
    } else if (action.kind === "move") {
      setSel((s) => Math.min(Math.max(0, s + action.delta), level1Count - 1));
    } else if (action.kind === "cancel") {
      onCancel?.();
      return "closed";
    } else if (!isListKey(ch)) {
      return "drop"; // typed text is not for this list, and neither is the Enter that ends it
    }
  });

  if (vendorForModels !== undefined && confirm !== undefined) {
    // W3-10 — expensive-pick confirm: quote the operator's own projected $/day + a cheaper option.
    return (
      <Box borderStyle="round" borderColor={theme.warn} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
        <Text bold color={theme.text}>{"This model costs more"}</Text>
        <Box marginTop={1}>
          <Text color={theme.text}>{confirm.assessment.prompt ?? `Switch to ${confirm.modelId}?`}</Text>
        </Box>
        {confirm.assessment.suggestion !== undefined ? (
          <Text color={theme.muted}>{confirm.assessment.suggestion}</Text>
        ) : null}
        <Box marginTop={1} flexDirection="column">
          {expensiveAnswers(confirm).map(([answer, words], index) => <PlainLine key={answer} theme={theme} active={index === answerSel} words={words} />)}
        </Box>
        <Box marginTop={1}>
          {tooEarly === undefined ? <ChoiceHint theme={theme} /> : <Text color={theme.warn}>{tooEarly}</Text>}
        </Box>
      </Box>
    );
  }

  if (vendorForModels !== undefined) {
    return (
      <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
        <Text bold color={theme.accent} wrap={modelWindow.windowed ? "truncate-end" : "wrap"}>
          {modelFilter !== undefined
            ? `${vendorForModels.label} — pick a model · showing ${shownCount} of ${catalogCount}`
            : `${vendorForModels.label} — pick a model · ${catalogCount} ${catalogCount === 1 ? "model" : "models"}`}
        </Text>
        <Box flexDirection="column" marginTop={1}>
          {modelRows.slice(modelWindow.start, modelWindow.start + modelWindow.count).map((row, offset) => {
            const i = modelWindow.start + offset;
            const active = modelSel === i;
            const isCurrent = isCurrentModel(vendorForModels.vendor, row.id);
            return (
              <Text key={row.id} wrap={modelWindow.windowed ? "truncate-end" : "wrap"}>
                <Text color={active ? theme.accentBright : theme.dim}>{markOf(active)}</Text>
                {/* S23: reserve the 2-cell marker gutter that level-1 rows use for ●/○, so the number/label column
                    stays at the same x across both picker levels (no left lurch when entering the model list). */}
                <Text>{"  "}</Text>
                <Text color={active ? theme.accentBright : row.custom ? theme.muted : theme.text} bold={active} inverse={active}>
                  {`${i + 1}. ${row.id}`}
                </Text>
                {row.cost !== undefined ? <Text color={theme.muted}>{`  ${row.cost.label}`}</Text> : null}
                {row.isNew === true ? <Text color={theme.accent}>{"  new"}</Text> : null}{row.isDeprecated === true ? <Text color={theme.warn}>{"  deprecated"}</Text> : null}
                {row.priceUnknown === true && (row.isNew === true || usageVolume !== undefined) ? <Text color={theme.dim}>{"  price unknown"}</Text> : null}
                {row.managedPolicyReason !== undefined ? <Text color={theme.warn}>{`  blocked: ${row.managedPolicyReason}`}</Text> : null}
                {row.unavailableReason !== undefined ? <Text color={theme.warn}>{`  ${row.unavailableReason}`}</Text> : null}
                {isCurrent ? <Text color={theme.success}>{"  ● current"}</Text> : null}
              </Text>
            );
          })}
        </Box>
        {searchLine ? <PlainLine theme={theme} active={modelSel === models.length} words={`  ${models.length + 1}. Search by name`} /> : null}
        <Box marginTop={1} flexDirection="column">
          {modelFilter !== undefined ? <Text color={theme.text} wrap="truncate-end">{`Name: ${modelFilter}▏`}</Text> : null}
          <ChoiceHint theme={theme} />
          {anyProvisional ? (
            <Text color={theme.dim}>{"≈ = projected at your last-7-day volume · provisional rates"}</Text>
          ) : null}
        </Box>
      </Box>
    );
  }

  const activeBadge = currentModel !== undefined && currentModel.length > 0 ? ` · active: ${currentModel}` : "";
  return (
    <Box borderStyle="round" borderColor={theme.glow} backgroundColor={theme.panel} flexDirection="column" paddingX={1}>
      <Text bold color={theme.accent} wrap="truncate-end">
        {providerFilter !== undefined
          ? `select model${activeBadge} · showing ${providerRows.length} of ${options.length} providers`
          : vendors.windowed
            ? `select model${activeBadge} · ${vendors.start + 1}–${vendors.start + vendors.count} of ${providerRows.length} providers`
            : `select model${activeBadge}`}
      </Text>
      <Box flexDirection="column" marginTop={1}>
        {providerRows.length === 0 ? (
          <Text color={theme.muted}>{providerFilter !== undefined ? "no providers match the filter" : "no models available"}</Text>
        ) : (
          providerRows.slice(vendors.start, vendors.start + vendors.count).map((option, offset) => (
            <ModelPickerRow key={option.vendor} theme={theme} option={option} index={vendors.start + offset} active={sel === vendors.start + offset} singleLine={vendors.windowed} />
          ))
        )}
        {lastLines.map((line, index) => <PlainLine key={line} theme={theme} active={sel === providerRows.length + index} words={`  ${providerRows.length + index + 1}. ${wordsOf(line)}`} />)}
      </Box>
      {refreshNote !== undefined ? (
        <Text color={refreshing ? theme.muted : theme.text} wrap="truncate-end">{refreshNote}</Text>
      ) : null}
      <Box marginTop={1} flexDirection="column">
        {providerFilter !== undefined ? <Text color={theme.text} wrap="truncate-end">{`Name: ${providerFilter}▏`}</Text> : null}
        {/* S24: with no rows at all, only Esc does something. */}
        {level1Count === 0 ? <ChoiceHint theme={theme} text="Esc back" /> : <ChoiceHint theme={theme} />}
      </Box>
    </Box>
  );
}

/** The answers to the question about a model that costs more, in their order on the card. */
function expensiveAnswers({ modelId, assessment }: ExpensiveConfirm): readonly (readonly [answer: Exclude<ExpensiveConfirmAction, "noop">, words: string])[] {
  return [
    ["accept", `Use ${modelId}`],
    ...(assessment.cheaper !== undefined ? [["cheaper", `Use ${assessment.cheaper.modelId} instead`] as const] : []),
    ["cancel", "Go back"],
  ];
}

/**
 * The picker's last row, which opens the login menu: "Connect another provider" once one is connected,
 * "Connect a provider" while none is (the offline `echo` row is always available and does not count).
 */
export function connectProviderRowLabel(options: readonly TuiModelOption[]): string {
  return options.some((option) => option.configured && option.vendor !== "echo") ? "Connect another provider" : "Connect a provider";
}

/**
 * The marks after a model row's id, as the row renders them: "new" for a model a refresh added recently, and
 * "price unknown" when no rate is known and a price would otherwise be expected (a new row, or any row while
 * costs are shown). Never a guessed figure.
 */
export function modelRowNote(row: { readonly isNew?: boolean; readonly isDeprecated?: boolean; readonly priceUnknown?: boolean; readonly managedPolicyReason?: string; readonly unavailableReason?: string }, showingCosts: boolean): string {
  return `${row.isNew === true ? "  new" : ""}${row.isDeprecated === true ? "  deprecated" : ""}${row.priceUnknown === true && (row.isNew === true || showingCosts) ? "  price unknown" : ""}${row.managedPolicyReason !== undefined ? `  blocked: ${row.managedPolicyReason}` : ""}${row.unavailableReason !== undefined ? `  ${row.unavailableReason}` : ""}`;
}
