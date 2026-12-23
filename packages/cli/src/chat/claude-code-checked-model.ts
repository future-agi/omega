import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import {
  canDenyClaude,
  checkManagedModelPolicy,
  claudeCodeBareName,
  claudeCodePicks,
  type ManagedSettings,
  permittedClaudeCodeModels,
  permitsShortClaudeName,
} from "./managed-settings.js";

/**
 * The model for a start on which nobody typed one: `saved` is the one in a settings file, `standard` the one Omega uses
 * without it. Managed model rules never stop such a start while they permit one of Claude Code's models: it goes on
 * with that one, and `instead` is the one it is not.
 */
export function untypedClaudeCodeModel(
  settings: ManagedSettings,
  standard: string,
  saved?: string,
): { readonly model: string; readonly instead?: string } {
  const permitted = (name: string) =>
    checkManagedModelPolicy(settings, name, "claude-code").allowed;
  if (saved !== undefined && (!claudeCodePicks(saved) || permitted(saved))) return { model: saved };
  if (saved === undefined && permitted(standard)) return { model: standard };
  const model = permittedClaudeCodeModels(settings)[0];
  if (model === undefined) return { model: saved ?? standard };
  return { model, instead: saved ?? standard };
}

/** The line that names the model Claude Code starts on when nobody typed one, and why it is not `instead`. */
export function startedModelNotice(started: string, instead?: string): string {
  const why =
    instead === undefined
      ? ""
      : claudeCodePicks(instead)
        ? ` ("${instead}" can't be checked, because Claude Code picks that model itself)`
        : ` ("${instead}" is not permitted)`;
  return `Claude Code starts on ${started}, which your organization's model rules permit${why}. To choose another permitted model, use --model.`;
}

/** Whether any rule can be about Claude Code's models: an allowlist always is, a denylist rule for other vendors is not. */
export function rulesOnClaude(settings: ManagedSettings): boolean {
  return (
    settings.models?.allowlist !== undefined ||
    (settings.models?.denylist ?? []).some(canDenyClaude)
  );
}
/**
 * Whether the rules hold only when Claude Code runs exactly the model that was checked for `name`: a denylist rule can be
 * about Anthropic's models, or the allowlist permits no more than some of their versions. A rule for the name itself
 * (`sonnet`) or for all of them (`anthropic/*`) permits whichever model Claude Code has for it.
 */
function mustRunChecked(settings: ManagedSettings, name: string): boolean {
  const { allowlist, denylist = [] } = settings.models ?? {};
  if (denylist.some(canDenyClaude)) return true;
  if (allowlist === undefined) return false;
  const bare = claudeCodeBareName(name);
  if (canonicalizeModelAlias("anthropic", bare) !== bare)
    return !permitsShortClaudeName(allowlist, bare);
  return !checkManagedModelPolicy(settings, bare.replace(/\d.*$/u, "0"), "claude-code").allowed;
}

export type CheckedClaudeCodeModel =
  { readonly ok: true; readonly model: string } | { readonly ok: false; readonly reason: string };

/**
 * The model to start Claude Code on. Each version of Claude Code has models of its own for the short names (`sonnet`),
 * which need not be the ones Omega checks the managed model rules for. Where the rules need it, Claude Code is started by
 * the full name that was checked, or on the model that its own variable (`ANTHROPIC_DEFAULT_SONNET_MODEL`) sets for the
 * short name, once the rules permit that one too. Any other name, and every name without such rules, goes as typed.
 */
export function checkedClaudeCodeModel(
  settings: ManagedSettings,
  typed: string,
  env: NodeJS.ProcessEnv,
): CheckedClaudeCodeModel {
  const bare = claudeCodeBareName(typed);
  const full = canonicalizeModelAlias("anthropic", bare);
  if (full === bare || !mustRunChecked(settings, typed)) return { ok: true, model: typed };
  // A context size at the end of the name (`sonnet[1m]`) stays: Claude Code reads it apart from the model.
  const size = CONTEXT_SIZE.exec(typed.trim())?.[0] ?? "";
  const variable = `ANTHROPIC_DEFAULT_${bare.toUpperCase()}_MODEL`;
  const set = env[variable]?.trim() ?? "";
  if (set === "") return { ok: true, model: full + size };
  const check = checkManagedModelPolicy(settings, set, "claude-code");
  if (check.allowed && /^[A-Za-z0-9]\S*$/u.test(set))
    return { ok: true, model: CONTEXT_SIZE.test(set) ? set : set + size };
  // One sentence, because a chat that can't start shows only the first.
  return {
    ok: false,
    reason: `${variable} sets Claude Code's model for "${typed}" to "${set.slice(0, 64)}", which ${check.allowed ? "is no model name" : "your organization's model rules don't permit"}: change that variable, or name a permitted model by its full name.`,
  };
}
const CONTEXT_SIZE = /(?:\[\dm\])+$/iu;

/**
 * The environment to start Claude Code in on `model`. It replaces some older full names (`claude-opus-4-1`) by a newer
 * model of its own choice; where the rules need the model that was checked, this switch of its own keeps it there.
 */
export function checkedClaudeCodeEnv(
  settings: ManagedSettings,
  model: string | undefined,
  env: NodeJS.ProcessEnv,
): NodeJS.ProcessEnv {
  return model !== undefined && mustRunChecked(settings, model)
    ? { ...env, CLAUDE_CODE_DISABLE_LEGACY_MODEL_REMAP: "1" }
    : env;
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
