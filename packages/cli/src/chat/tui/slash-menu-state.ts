import {
  filterSlashEntries,
  SLASH_MENU_ALL,
  slashMenuCategoryIds,
  slashMenuNoMatchSuggestions,
  slashMenuTabRows,
  type SlashMenuEntry,
} from "./components/SlashMenu.js";
import {
  activeSlashArg,
  filterSlashArgChoices,
  slashArgChoices,
  type ActiveSlashArg,
  type SlashArgMatch,
  type SlashArgSources,
} from "./slash-args.js";

/**
 * Which slash card the composer shows for a draft, and what it holds — one pure function of the draft and
 * the few things the user did to the menu (dismissed it, picked a group tab).
 *
 * The composer computes this TWICE per keystroke on purpose: once to PAINT, and once inside the key
 * handler from the draft as it is at that keystroke. Keys arrive faster than frames. When `/mo` and Tab
 * arrive inside one render window, a handler that consulted the last painted list (the bare-"/" list)
 * completed `/help`; reading the live draft makes the outcome depend only on the keys pressed, never on
 * how fast the screen kept up. The painted frame shows the same list a moment later.
 */
export interface SlashMenuInputs {
  readonly value: string;
  readonly commandEntries: readonly SlashMenuEntry[];
  readonly knownCommandTokens: Pick<ReadonlySet<string>, "has">;
  readonly recency?: ReadonlyMap<string, number>;
  readonly argumentChoices?: SlashArgSources;
  readonly menuDismissed: boolean;
  readonly slashCategory: string | undefined;
  readonly slashArgDismissed: boolean;
}

export interface SlashMenus {
  /** Every command matching the first token; on a bare "/", every command the menu offers. */
  readonly rawMenuMatches: readonly SlashMenuEntry[];
  /** The tabs ←/→ step through: only on a bare "/", because a typed word searches every command. */
  readonly slashCategories: readonly string[];
  readonly activeSlashCategory: string | undefined;
  /** The rows the command menu lists (the open tab's). */
  readonly menuMatches: readonly SlashMenuEntry[];
  /** The typed token when nothing matches it and it is not a known command (the did-you-mean card). */
  readonly slashNoMatchToken: string | undefined;
  readonly slashNoMatchSuggestions: readonly SlashMenuEntry[];
  /** `/command <partial>` when the command has a value list. */
  readonly slashArg: ActiveSlashArg | undefined;
  readonly slashArgMatches: readonly SlashArgMatch[];
  /** All values of the active value list (for the digit rule and the "of N" count). */
  readonly slashArgAll: number;
  readonly slashOpen: boolean;
  readonly slashArgOpen: boolean;
}

export function computeSlashMenus(input: SlashMenuInputs): SlashMenus {
  const { value, commandEntries } = input;
  const rawMenuMatches = input.menuDismissed
    ? []
    : filterSlashEntries(
        value,
        commandEntries,
        input.recency !== undefined ? { recency: input.recency } : {},
      );
  const slashCategories = value === "/" ? slashMenuCategoryIds(rawMenuMatches) : [];
  const activeSlashCategory =
    input.slashCategory !== undefined && slashCategories.includes(input.slashCategory)
      ? input.slashCategory
      : slashCategories.length > 0
        ? SLASH_MENU_ALL
        : undefined;
  const menuMatches = slashMenuTabRows(rawMenuMatches, activeSlashCategory);
  const slashNoMatchToken =
    !input.menuDismissed &&
    commandEntries.length > 0 &&
    value.startsWith("/") &&
    value !== "/" &&
    !/\s/.test(value) &&
    rawMenuMatches.length === 0 &&
    // A command the composer knows is never "No command": `/m1` (an alias of the unlisted /readiness) matches no
    // menu row, yet Enter runs it.
    !input.knownCommandTokens.has(value.toLowerCase())
      ? value
      : undefined;
  const slashNoMatchSuggestions =
    slashNoMatchToken !== undefined
      ? slashMenuNoMatchSuggestions(slashNoMatchToken, commandEntries)
      : [];
  const slashArg = activeSlashArg(value, input.argumentChoices);
  const slashArgMatches =
    slashArg !== undefined && !input.slashArgDismissed
      ? filterSlashArgChoices(slashArg, input.argumentChoices)
      : [];
  const slashOpen = menuMatches.length > 0;
  return {
    rawMenuMatches,
    slashCategories,
    activeSlashCategory,
    menuMatches,
    slashNoMatchToken,
    slashNoMatchSuggestions,
    slashArg,
    slashArgMatches,
    slashArgAll:
      slashArg !== undefined ? slashArgChoices(slashArg.command, input.argumentChoices).length : 0,
    slashOpen,
    slashArgOpen: !slashOpen && slashArgMatches.length > 0,
  };
}

/**
 * Split a chunk a fast typist's terminal delivered in one piece (`/mo⇥`, `/eff⇥hi`) at its Tab characters,
 * so each Tab acts as the completion key it was. Only on a slash line — the draft or the chunk starts with
 * `/` — where a Tab is never content; anywhere else a Tab in a chunk is pasted text and stays as it is.
 * Undefined when there is nothing to split.
 */
export function slashTabPieces(input: string, draft: string): readonly string[] | undefined {
  if (input.length < 2 || !input.includes("\t") || /[\r\n]/.test(input)) {
    return undefined;
  }
  if (!draft.trimStart().startsWith("/") && !(draft.length === 0 && input.startsWith("/"))) {
    return undefined;
  }
  return input.split(/(\t)/).filter((piece) => piece.length > 0);
}
