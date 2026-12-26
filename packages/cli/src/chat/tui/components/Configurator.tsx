import { Text } from "ink";
import type { WithTheme } from "../types.js";
import { modelPickerAction } from "./ModelPicker.js";
import { useLiveState } from "../live-state.js";
import { isListKey, usePickerInput } from "../picker-input.js";
import { ChoiceView } from "./ChoiceScreen.js";

/**
 * A look is chosen by seeing it: the marked line is applied at once (`onPreview`), Enter keeps it (`onCommit`), and Esc brings back the one
 * that was there when the list opened (`onCancel`).
 */

export interface ConfiguratorOption {
  /** The slug committed + persisted (a theme / skin / spinner-style name). */
  readonly name: string;
  /** Human label for the row. */
  readonly label: string;
  /** A one-line, TRUE gloss of what the option is (optional). */
  readonly detail?: string;
  /**
   * An optional STATIC sample rendered dim on the row (e.g. a spinner style's frame glyphs
   * `⠋ ⠙ ⠹ …`) — never animated, so no timer is introduced.
   */
  readonly sample?: string;
  /** Optional TrueColor swatch hexes rendered as compact `██` blocks next to the theme name. */
  readonly swatches?: readonly string[];
}

export interface ConfiguratorProps extends WithTheme {
  /** The title of the list. */
  readonly title: string;
  readonly options: readonly ConfiguratorOption[];
  /** The value active when the overlay opened — the initial highlight AND the Esc-restore target. */
  readonly currentName: string;
  /** Fired on every highlight move: apply the setting live WITHOUT persisting it (the preview). */
  readonly onPreview: (name: string) => void;
  /** Fired on Enter / a 1-9 quick-pick: keep + persist the value (the App appends the "(saved)" receipt). */
  readonly onCommit: (name: string) => void;
  /** Fired on Esc: restore the value active at open (the App re-applies the snapshotted `currentName`). */
  readonly onCancel: () => void;
  /** Optional visible row cap so tall option lists scroll cleanly on compact (e.g. 80x24) terminals. */
  readonly maxRows?: number;
  readonly columns?: number;
}

/** The row index the overlay opens on: the current value, or 0 when it is not in the list (pure). */
export function configuratorInitialIndex(
  options: readonly ConfiguratorOption[],
  currentName: string,
): number {
  const i = options.findIndex((o) => o.name === currentName);
  return i >= 0 ? i : 0;
}

export function Configurator({ theme, title, options, currentName, onPreview, onCommit, onCancel, maxRows, columns }: ConfiguratorProps) {
  const [sel, setSel, liveSel] = useLiveState(configuratorInitialIndex(options, currentName));

  usePickerInput((ch, key, pasted) => {
    if (pasted) return "for-message";
    const sel = liveSel();
    const action = modelPickerAction(ch, key, sel, options.length);
    if (action.kind === "select") {
      // Enter on the highlight, or a digit jumping straight to the n-th row. `onCommit` applies the
      // value itself, so a quick-pick that skipped the intermediate previews still lands correctly.
      const picked = options[action.index];
      if (picked !== undefined) {
        onCommit(picked.name);
        return "closed";
      }
    } else if (action.kind === "move") {
      const next = Math.min(Math.max(0, sel + action.delta), options.length - 1);
      if (next !== sel) {
        setSel(next);
        const opt = options[next];
        if (opt !== undefined) {
          onPreview(opt.name); // live, non-persisting — the whole TUI reflects the highlighted value
        }
      }
    } else if (action.kind === "cancel") {
      onCancel();
      return "closed";
    } else if (!isListKey(ch)) {
      return "drop"; // typed text is not for this list, and neither is the Enter that ends it
    }
  });

  return (
    <ChoiceView
      theme={theme}
      title={title}
      notes={["The screen shows each one while you look. Esc brings the old one back."]}
      lines={options.map((opt) => ({
        words: opt.label,
        more: (
          <>
            {(opt.swatches ?? []).map((hex, at) => (
              <Text key={at} color={hex}>
                ██
              </Text>
            ))}
            {[opt.sample, opt.detail, opt.name === currentName ? "· now" : undefined].filter((part) => part !== undefined).map((part, at) => (at === 0 && (opt.swatches ?? []).length === 0 ? part : `  ${part}`)).join("")}
          </>
        ),
      }))}
      marked={sel}
      columns={columns}
      room={maxRows !== undefined && maxRows > 0 ? maxRows : undefined}
    />
  );
}
