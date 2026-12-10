// The worker variables that give a served project's runs a durable tool journal: one concern. No @omega/core import:
// `omega serve` (the parent) computes them and the worker bootstrap (tool-journal.ts) reads them.
import path from "node:path";

/** The absolute path of the run store file the worker keeps its tool journal in. Set only by `omega serve`. */
export const STUDIO_TOOL_JOURNAL_STORE_ENV = "OMEGA_STUDIO_TOOL_JOURNAL_STORE";
/** `"1"` when a tool node or an agent's tool call with no journal must be refused (a deployment). */
export const STUDIO_TOOL_JOURNAL_REQUIRED_ENV = "OMEGA_STUDIO_TOOL_JOURNAL_REQUIRED";

/** `env` without either variable: what a parent inherited is never trusted to name a journal. */
export function withoutStudioToolJournalEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  const kept = { ...env };
  delete kept[STUDIO_TOOL_JOURNAL_STORE_ENV];
  delete kept[STUDIO_TOOL_JOURNAL_REQUIRED_ENV];
  return kept;
}

/**
 * The variables `omega serve` adds to its worker's environment: the store file (never for `:memory:`, which has no
 * file to share) and, for a deployment, the requirement. `{}` when there is nothing to add.
 */
export function studioToolJournalEnv(options: { readonly storePath: string; readonly required: boolean }): Readonly<Record<string, string>> {
  if (options.storePath === ":memory:") return {};
  return {
    [STUDIO_TOOL_JOURNAL_STORE_ENV]: path.resolve(options.storePath),
    ...(options.required ? { [STUDIO_TOOL_JOURNAL_REQUIRED_ENV]: "1" } : {})
  };
}
