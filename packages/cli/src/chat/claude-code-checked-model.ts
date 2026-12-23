import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import { claudeCodeBareName, type ManagedSettings } from "./managed-settings.js";

/**
 * The model to start Claude Code on. Each version of Claude Code has models of its own for the short names (`sonnet`),
 * which need not be the ones Omega checks the managed model rules for. So under such rules it is started by the full
 * name that was checked. Without rules, and for a name that is no short one, it gets the name as it was typed.
 */
export function checkedClaudeCodeModel(settings: ManagedSettings, typed: string): string {
  if (settings.models === undefined) return typed;
  const bare = claudeCodeBareName(typed);
  const full = canonicalizeModelAlias("anthropic", bare);
  // A context size at the end of the name (`sonnet[1m]`) stays: Claude Code reads it apart from the model.
  return full === bare ? typed : full + (/(?:\[\dm\])+$/iu.exec(typed.trim())?.[0] ?? "");
}

/**
 * The environment to start Claude Code in. It replaces some older full names (`claude-opus-4-1`) by a newer model of its
 * own choice; under managed model rules this switch of its own keeps it on the model that was checked.
 */
export function checkedClaudeCodeEnv(
  settings: ManagedSettings,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return settings.models === undefined
    ? env
    : { ...env, CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1" };
}

/**
 * Claude Code's `error`, and before it, when it was started on the full name for `typed` and the error names that model,
 * what Omega did and what helps. It comes first because a chat shows only the start of a long error.
 */
export function checkedClaudeCodeModelError(typed: string, started: string, error: string): string {
  if (typed === started || !error.includes(started)) return error;
  return `Your organization's model rules make Omega start Claude Code on "${started}" for "${typed}". If it doesn't know that model, update Claude Code or name another permitted model. ${withoutJsonBody(error)}`;
}

/** `error` with the server's own sentence for the JSON it ends with, which older versions print whole and a chat would show alone. */
function withoutJsonBody(error: string): string {
  const at = error.indexOf("{");
  if (at < 0) return error;
  try {
    const body = JSON.parse(error.slice(at)) as { error?: { message?: unknown } };
    return typeof body.error?.message === "string"
      ? error.slice(0, at) + body.error.message
      : error;
  } catch {
    return error;
  }
}
