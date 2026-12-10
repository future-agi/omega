/**
 * The refusal `load_skill` gives while directory trust withholds a project skill, as a `{ code, cause, next }`
 * envelope. The model reads the tool's error text (it carries `LOAD_SKILL_TRUST_HINT`); a screen shows the cause, then
 * `Next:` with the trust command of that surface: `/trust` in the full-screen chat, the `omega permissions` command in
 * line mode and in `--json`. It imports nothing, so the line-mode card renderer reads it without loading the skill loader.
 */

/** The tool's name, as `learned-skills-loader.ts` registers it. */
const TOOL_NAME = "load_skill";

/**
 * The line `load_skill` adds to its error while directory trust withholds project skills: how to trust the folder.
 * The full-screen chat's tool card and the line-mode card read it to show the trust refusal in place of a failure.
 */
export const LOAD_SKILL_TRUST_HINT = "Project skills are withheld because this directory runs reduced (or its trust log does not verify); to load them, trust it: /trust in the full-screen chat, or `omega permissions trust-directory trusted`.";

/** The stable code of the refusal. */
export const LOAD_SKILL_TRUST_WITHHELD_CODE = "SKILL_WITHHELD_BY_DIRECTORY_TRUST";

/** The refusal envelope: maps 1:1 to the shared `{ code, cause, next }` shape. */
export interface LoadSkillTrustRefusal {
  readonly code: typeof LOAD_SKILL_TRUST_WITHHELD_CODE;
  readonly cause: string;
  readonly next: string;
}

const CAUSE = "This directory runs reduced, so directory trust withholds the project skill's text.";
const NEXT_LINE = "run `omega permissions trust-directory trusted` in this folder, then ask again.";
const NEXT_TUI = "Type /trust to trust this folder, then ask again.";

/**
 * The envelope for a `load_skill` error that carries the trust line, or undefined for any other tool or error.
 * `surface` picks the trust command `next` names: "tui" for the full-screen chat, "line" for line mode and `--json`.
 */
export function loadSkillTrustRefusal(toolName: string, error: string | undefined, surface: "line" | "tui"): LoadSkillTrustRefusal | undefined {
  if (toolName !== TOOL_NAME || typeof error !== "string" || !error.includes(LOAD_SKILL_TRUST_HINT)) return undefined;
  return { code: LOAD_SKILL_TRUST_WITHHELD_CODE, cause: CAUSE, next: surface === "tui" ? NEXT_TUI : NEXT_LINE };
}
