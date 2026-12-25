import { canonicalizeModelAlias } from "../connect/model-aliases.js";
import {
  canDenyClaude,
  checkManagedModelPolicy,
  claudeCodeBareName,
  claudeCodePicks,
  type ManagedSettings,
  permittedClaudeCodeModels,
  refusedForClaudeCodeIn190,
  permitsShortClaudeName,
} from "./managed-settings.js";

/**
 * The model for a start on which nobody typed one: `saved` is the one in a settings file, `standard` the one Omega uses
 * without it. Where the rules refuse it, the start goes on with a model they permit, and `why` says so. Only a saved
 * model that Omega 1.9.0 refused as well stops the start, and the refusal gives a permitted one.
 */
export function untypedClaudeCodeModel(
  settings: ManagedSettings,
  standard: string,
  env: NodeJS.ProcessEnv,
  saved?: string,
):
  | { readonly ok: true; readonly model: string; readonly why?: string }
  | { readonly ok: false; readonly reason: string } {
  const wanted = saved ?? standard;
  const rules = "your organization's model rules";
  const refused = (name: string): { readonly reason: string; readonly why: string } | undefined => {
    const check = checkManagedModelPolicy(settings, name, "claude-code");
    const start = checkedClaudeCodeModel(settings, name, env);
    if (check.allowed) return start.ok ? undefined : start;
    const which =
      saved === undefined ? `Claude Code's usual model "${name}"` : `The saved model "${name}"`;
    const why = claudeCodePicks(name)
      ? `${which} can't be checked against ${rules}, because Claude Code picks it itself`
      : `${which} is not permitted by ${rules}`;
    return { reason: check.reason, why };
  };
  const refusal = refused(wanted);
  if (refusal === undefined) return { ok: true, model: wanted };
  const model = permittedClaudeCodeModels(settings).find(
    (name) => checkedClaudeCodeModel(settings, name, env).ok,
  );
  if (model === undefined) return { ok: false, reason: refusal.reason };
  if (saved === undefined || !refusedForClaudeCodeIn190(settings, saved))
    return { ok: true, model, why: refusal.why };
  // One sentence, because a chat that can't start shows only the first.
  return {
    ok: false,
    reason: `${refusal.reason.replace(/\.$/u, "")}; it is the saved model, and --model ${model} chooses a permitted one.`,
  };
}

/** The line that names the model Claude Code starts on when nobody typed one, and `why` it is not the usual or saved one. */
export function startedModelNotice(started: string, why?: string): string {
  const start =
    why === undefined
      ? `Claude Code starts on ${started}, which your organization's model rules permit`
      : `${why}, so Claude Code starts on ${started}`;
  return `${start}. To choose another permitted model, use --model.`;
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
 * (`sonnet`) or for all of them (`claude-code/*`) permits whichever model Claude Code has for it.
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

/** `reason` says what helps; `why` is only what is wrong, for a start that goes on with another model. */
export type CheckedClaudeCodeModel =
  | { readonly ok: true; readonly model: string }
  | { readonly ok: false; readonly reason: string; readonly why: string };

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
  if (check.allowed && /^[A-Za-z0-9]\S*$/u.test(set)) {
    // The variable can hold a short name too (`opus`); Claude Code doesn't look that one up in a variable again.
    const pinned = checkedClaudeCodeModel(settings, set, {});
    const model = pinned.ok ? pinned.model : set;
    return { ok: true, model: CONTEXT_SIZE.test(model) ? model : model + size };
  }
  const why = `${variable} sets Claude Code's model for "${typed}" to "${set.slice(0, 64)}", which ${check.allowed ? "is no model name" : "your organization's model rules don't permit"}`;
  return {
    ok: false,
    reason: `${why}: change that variable, or name a permitted model by its full name.`,
    why,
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
