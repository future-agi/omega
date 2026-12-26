import { useStdout } from "ink";
import { useRef, useState } from "react";
import type { WithTheme } from "../types.js";
import { filterChunkText, usePickerInput } from "../picker-input.js";
import { ownField } from "../../../own-fields.js";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { notYet } from "./approval-keys.js";
import { ChoiceView } from "./ChoiceScreen.js";
import { asAnswerKey, wasPressedAgain } from "../terminal-input-guard.js";
import { usePromptClock } from "./use-shown-ms.js";

/** The five kinds of things that `/manage` lists. */
export type ResourceManagerTabId = "agents" | "skills" | "memory" | "schedules" | "sessions";

export interface ResourceManagerItem {
  readonly id: string;
  readonly label: string;
  readonly detail?: string;
  readonly status?: string;
  /** False keeps this row out of the tab's delete gesture (for example a session that is not the open one). */
  readonly canDelete?: boolean;
}

export interface ResourceManagerTab {
  readonly id: ResourceManagerTabId;
  readonly label: string;
  readonly items: readonly ResourceManagerItem[];
  readonly loading?: boolean;
  readonly emptyLabel?: string;
  /** Which of the actions this kind has. */
  readonly canCreate?: boolean;
  readonly canEdit?: boolean;
  readonly canDelete?: boolean;
  /** The words of the lines that do them. An action without words has no line. */
  readonly openLabel?: string;
  readonly createLabel?: string;
  readonly editLabel?: string;
  readonly deleteLabel?: string;
}

export type ResourceManagerAction = "open" | "create" | "edit" | "delete";

export interface ResourceManagerProps extends WithTheme {
  readonly tabs: readonly ResourceManagerTab[];
  readonly columns?: number;
  readonly rows?: number;
  readonly onAction: (
    tab: ResourceManagerTabId,
    item: ResourceManagerItem,
    action: ResourceManagerAction,
  ) => void;
  readonly onClose: () => void;
}

/** Filter manager rows by the same human-visible fields the list renders (pure, testable). */
export function filterResourceManagerItems(
  items: readonly ResourceManagerItem[],
  query: string,
): readonly ResourceManagerItem[] {
  const needle = query.trim().toLowerCase();
  if (needle.length === 0) return items;
  return items.filter(
    (item) =>
      item.id.toLowerCase().includes(needle) ||
      item.label.toLowerCase().includes(needle) ||
      (item.detail?.toLowerCase().includes(needle) ?? false) ||
      (ownField(item, "status")?.toLowerCase().includes(needle) ?? false),
  );
}

/** The non-text actions owned by the manager (pure, shared by the component tests). */
export type ResourceManagerKey = {
  readonly upArrow?: boolean;
  readonly downArrow?: boolean;
  readonly return?: boolean;
  readonly escape?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
  readonly tab?: boolean;
  readonly shift?: boolean;
  readonly leftArrow?: boolean;
  readonly rightArrow?: boolean;
  readonly backspace?: boolean;
  readonly delete?: boolean;
};

export type ResourceManagerKeyAction =
  | { readonly kind: "cancel" }
  | { readonly kind: "open" }
  | { readonly kind: "delete" }
  | { readonly kind: "move"; readonly delta: number }
  | { readonly kind: "tab"; readonly delta: number }
  | { readonly kind: "noop" };

export function resourceManagerKeyAction(
  input: string,
  key: ResourceManagerKey,
): ResourceManagerKeyAction {
  if (key.escape || (key.ctrl && input === "c") || input === "q") return { kind: "cancel" };
  if (key.return || input === "o") return { kind: "open" };
  if (input === "d") return { kind: "delete" };
  if (key.upArrow || input === "k") return { kind: "move", delta: -1 };
  if (key.downArrow || input === "j") return { kind: "move", delta: 1 };
  if (key.leftArrow || (key.tab && key.shift)) return { kind: "tab", delta: -1 };
  if (key.rightArrow || key.tab) return { kind: "tab", delta: 1 };
  return { kind: "noop" };
}

function canDeleteRow(tab: ResourceManagerTab, item: ResourceManagerItem): boolean {
  return tab.canDelete === true && item.canDelete !== false;
}

const MAX_VISIBLE_ROWS = 12;

/** What can be done with one thing: each a line. */
function actionsOf(tab: ResourceManagerTab, item: ResourceManagerItem): readonly { readonly words: string; readonly action: ResourceManagerAction }[] {
  return [
    { words: tab.openLabel ?? "Show it", action: "open" as const },
    ...(tab.canEdit === true && tab.editLabel !== undefined ? [{ words: tab.editLabel, action: "edit" as const }] : []),
    ...(canDeleteRow(tab, item) ? [{ words: tab.deleteLabel ?? "Delete it", action: "delete" as const }] : []),
  ];
}

/** Which list is on the screen: the kinds of things, the things of one kind, or what can be done with one of them. */
type Stage = "kinds" | "items" | "one";

/**
 * `/manage`: the things a person has in Omega, kind by kind. Each list is chosen from in the same way, and Esc goes one list back. What a
 * line does is up to the App; deleting asks first. The arrows between the kinds, `/` and `d`, which asks, still work; no other letter does anything, so a typed word starts nothing.
 */
export function ResourceManager({ theme, tabs, columns, rows, onAction, onClose }: ResourceManagerProps) {
  const { stdout } = useStdout();
  const [view, setView] = useState({
    stage: (tabs.length > 1 ? "kinds" : "items") as Stage,
    tabIndex: 0,
    query: "",
    filtering: false,
    selection: 0,
    /** The marked line among the actions of one thing, and among the two answers before something is deleted. */
    act: 0,
    confirmId: undefined as string | undefined,
  });
  const live = useRef(view);
  const sync = (patch: Partial<typeof view>): void => {
    live.current = { ...live.current, ...patch };
    setView(live.current);
  };
  const things = (from: typeof view) => {
    const tab = tabs[Math.min(Math.max(0, from.tabIndex), Math.max(0, tabs.length - 1))];
    const items = tab === undefined || tab.loading === true ? [] : filterResourceManagerItems(tab.items, from.query);
    const canAdd = tab?.canCreate === true && tab.createLabel !== undefined && from.query === "";
    const count = items.length + (canAdd ? 1 : 0);
    const at = Math.min(Math.max(0, from.selection), Math.max(0, count - 1));
    return { tab, items, canAdd, count, at, item: items[at] };
  };

  const clock = usePromptClock(view.confirmId === undefined ? undefined : `delete ${view.confirmId}`);
  /** Why the last Enter did not answer that question. */
  const [tooEarly, setTooEarly] = useState<string | undefined>(undefined);
  usePickerInput((input, key, pasted) => {
    const { stage, act } = live.current;
    const { tab, items, canAdd, count, at, item } = things(live.current);
    if (tab === undefined) {
      onClose();
      return "closed";
    }
    const run = (on: ResourceManagerItem, action: ResourceManagerAction): "closed" => {
      onAction(tab.id, on, action);
      return "closed";
    };
    /** Something is deleted only after a question, so an Enter in the same read, which came before it was on the screen, is dropped. */
    const ask = (on: ResourceManagerItem): "drop" => {
      setTooEarly(undefined);
      sync({ confirmId: on.id, act: 0 });
      return "drop";
    };
    if (live.current.filtering) {
      if (key.escape) return sync({ filtering: false, query: "", selection: 0 });
      if (key.backspace || key.delete) return sync({ query: Array.from(live.current.query).slice(0, -1).join(""), selection: 0 });
      // The list follows the text, so Up, Down and Enter act on it without leaving the filter first.
      if (!pasted && (key.upArrow || key.downArrow)) return sync({ selection: Math.min(Math.max(0, at + (key.upArrow ? -1 : 1)), Math.max(0, count - 1)) });
      if (!pasted && key.return) return item === undefined ? undefined : run(item, "open");
      const text = !key.ctrl && !key.meta && !key.tab ? filterChunkText(input) : undefined;
      if (text !== undefined) sync({ query: live.current.query + text, selection: 0 });
      return undefined;
    }
    if (pasted) return "for-message";
    const asked = live.current.confirmId;
    if (asked !== undefined) {
      const answer = asAnswerKey(key, input);
      if (answer.upArrow || answer.downArrow) return sync({ act: answer.upArrow ? 0 : 1 });
      if (!answer.return || answer.meta) return answer.escape || input.length > 0 ? sync({ confirmId: undefined, act: 0 }) : undefined;
      const on = tab.items.find((candidate) => candidate.id === asked);
      if (act === 1 || on === undefined) return sync({ confirmId: undefined, act: 0 });
      // Too early or a held Enter: the question stays, and the next Enter answers it.
      if (!consentShortcutsArmed({ shownMs: clock.shownMs(), keyHeld: clock.keyHeld(), again: wasPressedAgain() })) {
        setTooEarly(notYet("Enter", clock.shownMs()));
        return undefined;
      }
      return run(on, "delete");
    }

    const action = resourceManagerKeyAction(input, key);
    if (action.kind === "cancel") {
      if (stage === "one") return sync({ stage: "items" });
      if (stage === "items" && tabs.length > 1 && key.escape) return sync({ stage: "kinds", query: "", selection: 0 });
      onClose();
      return "closed";
    }
    if (action.kind === "tab") return sync({ stage: "items", tabIndex: (live.current.tabIndex + action.delta + tabs.length) % tabs.length, selection: 0, query: "" });
    if (stage === "kinds") {
      if (action.kind === "move") return sync({ tabIndex: Math.min(Math.max(0, live.current.tabIndex + action.delta), tabs.length - 1) });
      if (action.kind === "open") return sync({ stage: "items", selection: 0 });
      return input.length > 0 ? "drop" : undefined;
    }
    if (stage === "one" && item !== undefined) {
      const lines = actionsOf(tab, item);
      if (action.kind === "move") return sync({ act: Math.min(Math.max(0, act + action.delta), lines.length - 1) });
      if (action.kind === "open") {
        const chosen = lines[act]?.action ?? "open";
        return chosen === "delete" ? ask(item) : run(item, chosen);
      }
    }
    if (action.kind === "move") return sync({ selection: Math.min(Math.max(0, at + action.delta), Math.max(0, count - 1)) });
    if (input === "/") return sync({ stage: "items", filtering: true, query: "", selection: 0 });
    if (action.kind === "open") {
      if (item === undefined) return canAdd && at === items.length ? run({ id: "new", label: "new" }, "create") : undefined;
      return actionsOf(tab, item).length === 1 ? run(item, "open") : sync({ stage: "one", act: 0 });
    }
    if (action.kind === "delete" && item !== undefined && canDeleteRow(tab, item)) return ask(item);
    return action.kind === "noop" && input.length > 0 ? "drop" : undefined; // typed text, and the Enter that ends it, is not for this list
  });

  const { tab, items, canAdd, at, item } = things(view);
  const room = rows !== undefined ? Math.max(3, Math.min(MAX_VISIBLE_ROWS, rows - 10)) : MAX_VISIBLE_ROWS;
  const frame = { theme, columns: columns ?? stdout?.columns, room };
  if (tab === undefined) return null;
  const asked = view.confirmId === undefined ? undefined : tab.items.find((candidate) => candidate.id === view.confirmId);
  if (asked !== undefined) {
    const words = tab.deleteLabel ?? "Delete it";
    return <ChoiceView {...frame} title={asked.label} notes={asked.detail !== undefined ? [asked.detail] : []} lines={[{ words }, { words: "No, leave it as it is" }]} marked={view.act} early={tooEarly} />;
  }
  if (view.stage === "kinds") {
    return (
      <ChoiceView
        {...frame}
        title="What do you want to look at?"
        lines={tabs.map(({ label, items: all, loading }) => ({ words: label, more: loading === true ? "one moment" : all.length === 0 ? "none" : String(all.length) }))}
        marked={view.tabIndex}
      />
    );
  }
  if (view.stage === "one" && item !== undefined) {
    return <ChoiceView {...frame} title={item.label} notes={item.detail !== undefined ? [item.detail] : []} lines={actionsOf(tab, item)} marked={view.act} />;
  }
  const empty = tab.loading === true ? "One moment." : view.query !== "" ? "Nothing has these letters." : tab.items.length === 0 ? (tab.emptyLabel ?? "Nothing here yet.") : undefined;
  return (
    <ChoiceView
      {...frame}
      title={tab.label}
      notes={[...(view.filtering ? [`› ${view.query}`] : []), ...(empty !== undefined ? [empty] : [])]}
      lines={[
        ...items.map((one) => ({ words: one.label, more: [one.detail, ownField(one, "status")].filter((part) => part !== undefined).join(" · ") })),
        ...(canAdd ? [{ words: tab.createLabel! }] : []),
      ]}
      marked={at}
    />
  );
}
