/**
 * The refusal a tool call gets when the tool is not in this session's tool list (the runtime's allowlist, core
 * `runtime.ts`: "tool 'x' is not permitted for agent 'y' (not in its runtime tool allowlist)."). Nothing failed and no
 * connection is involved, so a screen shows its own cause and next step in place of the failure card's connection tail.
 * It imports nothing, so the line-mode card renderer and the full-screen card read it without loading the runtime.
 */

/** The code the full-screen card and line mode show for it. */
export const TOOL_NOT_IN_SESSION_CODE = "TOOL_NOT_IN_SESSION";

/** The runtime's refusal, whole: a tool's own error that quotes the words does not match. */
const ALLOWLIST_REFUSAL = /^tool '[^'\n]*' is not permitted for agent '[^'\n]*' \(not in its runtime tool allowlist\)\.?$/u;

export interface ToolAllowlistRefusal {
  readonly code: typeof TOOL_NOT_IN_SESSION_CODE;
  /** `<tool> is not available in this session: <reason>.` */
  readonly cause: string;
  /** The command that helps, without the `Next:` label. */
  readonly next: string;
}

/** The refusal for a runtime allowlist denial, or undefined for any other error. */
export function toolAllowlistRefusal(toolName: string, error: string | undefined): ToolAllowlistRefusal | undefined {
  if (typeof error !== "string" || !ALLOWLIST_REFUSAL.test(error.trim())) return undefined;
  const name = toolName.replace(/[^\w.:-]/gu, "").slice(0, 80) || "this tool";
  if (name === "load_skill") {
    return {
      code: TOOL_NOT_IN_SESSION_CODE,
      cause: "load_skill is not available in this session: no skill is loaded here, or directory trust withholds this folder's skills.",
      next: "/skills lists what loaded; /trust trusts this folder so its skills load."
    };
  }
  return {
    code: TOOL_NOT_IN_SESSION_CODE,
    cause: `${name} is not available in this session: it is not in this session's tool list.`,
    next: "/tools lists the tools this session offers."
  };
}
