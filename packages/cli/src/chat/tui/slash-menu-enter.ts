/**
 * OMEGA-QA-041 — what Enter means while the slash-command menu is open.
 *
 * One concern: turning (typed text, highlighted row, which key, did the user navigate) into one of
 * three outcomes. The Composer only applies the answer.
 *
 * The menu ranks fuzzily, so a token the user typed in full can leave a DIFFERENT command
 * highlighted: `/connectors` highlights `/connect`, `/retry-start` highlights `/retry`. Enter used
 * to overwrite the composer with the highlighted name whenever the typed text was not an exact
 * match — so the footer promised "Enter run" while the user's own token was replaced by a fuzzy
 * neighbour they never chose, and a second Enter ran that neighbour. `/connectors` ran `/connect`.
 *
 * The rule here is that Enter never runs a command the user neither typed nor selected:
 *
 *  - the typed token IS the highlighted command (or one of its aliases) → run it;
 *  - the typed token is a PREFIX of it (`/mo` against `/model`) → the operator is mid-word, so
 *    complete the composer to that command without running it. This is the affordance Enter has
 *    always had, and the case the defect never involved;
 *  - the operator explicitly chose the row — Tab, a 1-9 quick-pick, or Enter after moving the
 *    highlight with ↑/↓ or switching category tabs → complete, still without running;
 *  - otherwise → run exactly what was typed. `/connectors` is NOT a prefix of `/connect`, and
 *    `/retry-start` is not a prefix of `/retry`: those are whole tokens the operator typed and meant.
 *    An unregistered one then gets an honest "unknown command" with a suggestion, instead of
 *    silently becoming a different command.
 *
 * Tab remains the completion gesture, so typing a prefix and completing it costs one keystroke.
 */

/** The menu row Enter landed on (structural — avoids importing the TUI's command info type). */
export interface SlashMenuCandidate {
  readonly name: string;
  readonly aliases?: readonly string[];
}

export type SlashMenuEnterOutcome =
  /** Submit `text` verbatim — it is what the user typed. */
  | { readonly kind: "run"; readonly text: string }
  /** Put `${name} ` in the composer and wait; the user picked this row but has not run it. */
  | { readonly kind: "complete"; readonly name: string };

export interface SlashMenuEnterInput {
  /** The composer's current text (untrimmed is fine). */
  readonly typed: string;
  /** The highlighted row. */
  readonly picked: SlashMenuCandidate;
  /** True when this came from Enter; false for Tab and 1-9 quick-pick, which are explicit picks. */
  readonly fromEnter: boolean;
  /** True once the user has moved the highlight (↑/↓ or a category tab) for the current query. */
  readonly navigated: boolean;
  /**
   * F15 — every command name and alias the composer knows (lowercase), INCLUDING the alias stubs the
   * menu never lists. A token the user typed in full is a command in its own right even when the menu
   * highlights a longer one it happens to prefix.
   */
  readonly knownTokens?: ReadonlySet<string>;
}

export function resolveSlashMenuEnter(input: SlashMenuEnterInput): SlashMenuEnterOutcome {
  const typed = input.typed.trim();
  if (input.fromEnter && typed.length > 0) {
    if (equalsCommand(typed, input.picked.name)) {
      // Normalize to the registered spelling (the typed token may differ only in case).
      return { kind: "run", text: input.picked.name };
    }
    if ((input.picked.aliases ?? []).some((alias) => equalsCommand(typed, alias))) {
      // An alias the user typed dispatches on its own; running it keeps their wording.
      return { kind: "run", text: typed };
    }
    // F15 — `/cancel` highlights `/cancel-task`, `/todo` highlights `/todos`, `/q` highlights
    // `/quickstart`: the typed token is a strict prefix of the highlighted row, so the rule below read
    // it as half-typed and rewrote the composer to the neighbour instead of running the command the
    // user named. Measured over the live catalog, seven registered tokens could not be run with Enter
    // at all. A complete command name is never "half-typed", whatever the menu ranks first.
    if (!input.navigated && input.knownTokens?.has(typed.toLowerCase()) === true) {
      return { kind: "run", text: typed };
    }
  }
  // An explicit pick (Tab, 1-9, or Enter after navigating) completes; so does an empty composer,
  // which has nothing of the operator's own to run; so does a half-typed name.
  if (!input.fromEnter || input.navigated || typed.length === 0 || isPrefixOfCommand(typed, input.picked)) {
    return { kind: "complete", name: input.picked.name };
  }
  return { kind: "run", text: typed };
}

function equalsCommand(left: string, right: string): boolean {
  return left.toLowerCase() === right.toLowerCase();
}

/**
 * Is `typed` an unfinished spelling of this command? Only a strict prefix counts: `/mo` is on its
 * way to `/model`, while `/connectors` is a complete word that merely SHARES a prefix with
 * `/connect` — the operator finished typing it and meant it.
 */
function isPrefixOfCommand(typed: string, picked: SlashMenuCandidate): boolean {
  const needle = typed.toLowerCase();
  return [picked.name, ...(picked.aliases ?? [])]
    .map((name) => name.toLowerCase())
    .some((name) => name.length > needle.length && name.startsWith(needle));
}

// ── The NO-MATCH panel ───────────────────────────────────────────────────────
// GATE-TUI-001/002/003/004 — the same rule, for the panel the rule above did NOT cover.
//
// When the typed token matches nothing in the menu's entry list, the composer shows
// `No command /x — did you mean:` with fuzzy suggestions. Enter there APPLIED the highlighted
// suggestion: it rewrote the composer to `${name} ` — with a trailing space, so the composer sat in
// ARGUMENT mode. The command the user typed never ran, and the next thing they typed was submitted
// as an argument to a command they never chose. Measured in a PTY: typing `/changelog`, Enter,
// `/remote`, Enter submitted the single line `/channels /remote`. Two commands lost, a third
// executed unasked.
//
// A.2 left this branch alone on the reasoning that the substitution "is visible and consented to".
// That reasoning does not survive the frame. Enter is the SEND key; nobody types `/changelog`
// intending `/channels`, nothing on screen says the text is about to be replaced rather than run,
// and the trailing space that follows silently captures the next line as an argument.
//
// The deeper reason to run the typed token: the menu's entry list is not the registry. Every one of
// the twelve names in the Gate re-run — `/changelog`, `/offload`, `/remote` and the nine hosted
// compatibility commands — is absent from the list but ANSWERS when it reaches dispatch: three run,
// nine return an honest "needs hosted backend support" refusal. The only thing separating a command
// that refused honestly from one that was silently replaced was whether a lookalike happened to
// exist. Running what was typed hands every one of them to the layer that can answer.
//
// Suggestions are not removed — they are moved to the gestures that mean "I chose this": Tab, a
// 1-9 quick-pick, or Enter after moving the highlight.

export interface SlashNoMatchEnterInput {
  /** The composer's current text. */
  readonly typed: string;
  /** The highlighted suggestion, if the panel offered any. */
  readonly suggestion: SlashMenuCandidate | undefined;
  /** True when this came from Enter; false for Tab and 1-9, which are explicit picks. */
  readonly fromEnter: boolean;
  /** True once the user moved the highlight for the current query. */
  readonly navigated: boolean;
}

/**
 * What Enter (or Tab, or a quick-pick) means on the no-match panel. Same two outcomes as the menu
 * rule above, so both panels answer in one vocabulary.
 */
export function resolveSlashNoMatchEnter(input: SlashNoMatchEnterInput): SlashMenuEnterOutcome {
  const typed = input.typed.trim();
  // Nothing to suggest, or nothing typed to run: fall back to whichever is actually available.
  if (input.suggestion === undefined) {
    return { kind: "run", text: typed };
  }
  if (typed.length === 0) {
    return { kind: "complete", name: input.suggestion.name };
  }
  // An EXPLICIT pick applies the suggestion. A bare Enter runs what the operator typed.
  return !input.fromEnter || input.navigated
    ? { kind: "complete", name: input.suggestion.name }
    : { kind: "run", text: typed };
}

// ── The ARGUMENT picker ──────────────────────────────────────────────────────
// The value dropdown (`/effort <value>`, `/mode <value>`, `/theme <value>`) opens with row 0
// highlighted. Enter used to APPLY AND SUBMIT that row whatever the user had done, so a half-typed
// `/eff` + Enter (which completes to `/effort `) followed by a second Enter sent `/effort low`, and
// `/fa` Enter Enter turned `/fast on`: a settings change nobody chose, under a footer that said
// "⏎ run typed". The same three-way rule as the command menu now applies:
//
//  - Enter after moving the highlight, or a 1-9 quick-pick → run the chosen value (the forms flow);
//  - Enter on an exactly typed value → run it; on an empty value → run the bare command, which
//    reports the current setting; on a strict prefix of the highlighted value → fill it in and wait;
//  - Tab → fill the highlighted value in and wait (it is the completion key, never a send key).

export interface SlashArgEnterInput {
  /** The command owning the picker, e.g. `/effort`. */
  readonly command: string;
  /** What the user has typed after the command (may be empty). */
  readonly partial: string;
  /** The highlighted value. */
  readonly picked: string;
  /** Which key asked: Enter, Tab, or a 1-9 quick-pick digit. */
  readonly via: "enter" | "tab" | "digit";
  /** True once the user moved the highlight for the current value query. */
  readonly navigated: boolean;
}

export type SlashArgEnterOutcome =
  /** Submit `text` — the command with the value the user typed or chose. */
  | { readonly kind: "run"; readonly text: string }
  /** Put `text` in the composer and wait for the user to send it. */
  | { readonly kind: "fill"; readonly text: string };

export function resolveSlashArgEnter(input: SlashArgEnterInput): SlashArgEnterOutcome {
  const chosen = `${input.command} ${input.picked}`;
  if (input.via === "tab") {
    return { kind: "fill", text: chosen };
  }
  if (input.via === "digit" || input.navigated) {
    return { kind: "run", text: chosen };
  }
  const partial = input.partial.trim();
  if (partial.length === 0) {
    return { kind: "run", text: input.command };
  }
  if (equalsCommand(partial, input.picked)) {
    return { kind: "run", text: chosen };
  }
  return input.picked.toLowerCase().startsWith(partial.toLowerCase())
    ? { kind: "fill", text: chosen }
    : { kind: "run", text: `${input.command} ${partial}` };
}
