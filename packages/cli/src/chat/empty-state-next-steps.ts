/**
 * GATE-RW-205 (QA-0286) — the next step an idle/empty-state control receipt owes the user.
 *
 * The acceptance is "commands report WHY no action is possible AND give next steps". /verify and
 * /eval already do both — /verify prints an ordered `next:` chain (verification-surface.ts), /eval
 * prints its syntax plus "ask something first". /redo, /undo, /side and /stop printed only the why.
 * They now share this table so the four receipts read the same way and can be checked in one place.
 *
 * Every command named below is a real slash command (command-palette.ts / tui/slash.ts) and does
 * what the chain says it does. A step that is not a command is written as `Ask: …` — the same
 * convention dogfood-surface.ts uses inside its in-chat script chain — so the receipt never
 * implies a command exists that does not.
 */

/** The controls whose empty state this table covers. */
export type ChatEmptyStateControl = "undo" | "redo" | "side" | "stop";

export interface ChatEmptyStateReceipt {
  /** Why the control cannot act. Kept verbatim from the pre-existing receipts so nothing regresses. */
  readonly why: string;
  /** What a person reads in the full-screen chat: the same in one or two sentences, with the way on. */
  readonly forPerson: string;
  /** Ordered steps that take the user from this empty state to a state where the control does something. */
  readonly next: readonly string[];
}

export const CHAT_EMPTY_STATE_RECEIPTS: Readonly<Record<ChatEmptyStateControl, ChatEmptyStateReceipt>> = {
  // An empty undo stack has TWO causes and the receipt cannot tell them apart: no turn has applied a
  // file edit yet, or every edit was already undone (live-controller.ts `undoEdits` MOVES the entry
  // to the redo stack on success, emptying this one). So the `why` stays the bare, always-true line
  // and the chain covers both: /diff shows whether anything changed, /redo puts back an edit that was
  // already undone, and asking for a change is the route when there is genuinely nothing there.
  undo: {
    why: "nothing to undo: no change of Omega's file tools is left. What a shell command changed, /rewind --files or git can bring back",
    forPerson: "Nothing to undo. No file change by Omega is left; what /undo took back, /redo makes again. What a command changed, /rewind --files or git can bring back.",
    next: ["/diff", "/redo", "Ask: make a file change", "/undo"]
  },
  // Mirror image: the redo stack is filled ONLY by a successful /undo and is emptied by a successful
  // /redo, so "nothing to redo" is likewise the only claim that holds in both states, and the route
  // back runs through /undo either way.
  redo: {
    why: "nothing to redo",
    forPerson: "Nothing to redo. /undo takes the last change back, and /redo then makes it again.",
    next: ["/diff", "/undo", "/redo"]
  },
  // Bare /side lists notes; /side <note> adds one; /side clear empties the list (operator-state.ts).
  side: {
    why: "No side-channel notes are active.",
    forPerson: "No side notes yet. /side <note> adds one.",
    next: ["/side <note>", "/side", "/side clear"]
  },
  // /stop only stops the foreground turn. Background lanes keep running — /tasks is what shows them —
  // and /continue is what resumes a turn that was already cancelled.
  stop: {
    why: "no active turn to stop.",
    forPerson: "Nothing to stop. Omega is not working on a message. /tasks shows what runs in the background.",
    next: ["/tasks", "/continue", "Ask: send a task, then /stop"]
  }
} as const;

/**
 * /undo with an empty stack in a session resumed from disk. The undo history lives in the
 * process, so edits made before the resume are still on disk but cannot be undone here; say so
 * instead of implying nothing was ever edited. /rewind --files reads the same in-process history, so only git is
 * named as the way back.
 */
export const CHAT_UNDO_AFTER_RESUME_RECEIPT: ChatEmptyStateReceipt = {
  why: "nothing to undo: edits made before this session was resumed are not tracked by /undo. Git can bring them back",
  forPerson: "Nothing to undo. Edits made before this chat was resumed are not tracked by /undo; git can bring them back.",
  next: ["/diff", "/redo", "Ask: revert a change", "/undo"]
};

/**
 * `why`, then the ordered chain on the next line — the flat `label: value` block /verify's plan
 * receipt renders (verification-surface.ts `formatChatVerificationPlanReceipt`). `indent` is the
 * leading space each call site already puts on its own receipt lines; the TUI adds its own.
 */
export function formatChatEmptyStateReceipt(
  control: ChatEmptyStateControl,
  indent = "",
  options: { readonly resumedSession?: boolean } = {}
): string {
  const receipt = emptyStateReceipt(control, options);
  return `${indent}${receipt.why}\n${indent}next: ${receipt.next.join(" -> ")}`;
}

function emptyStateReceipt(control: ChatEmptyStateControl, options: { readonly resumedSession?: boolean }): ChatEmptyStateReceipt {
  return control === "undo" && options.resumedSession === true ? CHAT_UNDO_AFTER_RESUME_RECEIPT : CHAT_EMPTY_STATE_RECEIPTS[control];
}

/** The same for the full-screen chat, where only a person reads it. */
export const emptyStateForPerson = (control: ChatEmptyStateControl, options: { readonly resumedSession?: boolean } = {}): string =>
  emptyStateReceipt(control, options).forPerson;
