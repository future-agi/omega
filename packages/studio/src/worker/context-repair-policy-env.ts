// The worker variables that name promoted context repair policies, and the project default Studio applies
// when none is named: one concern. No @omega/core import: the parent (StudioWorkerHost) reads it.
import { existsSync, readFileSync } from "node:fs";
import path from "node:path";

/** The policy record store (a JSON file, or SQLite for .sqlite, .sqlite3 and .db) the worker's runs consult. */
export const STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV = "OMEGA_STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE";
/** The context record store the policies' preferred context records are read from. */
export const STUDIO_CONTEXT_STORE_ENV = "OMEGA_STUDIO_CONTEXT_STORE";

/**
 * The worker variables for the project's own promoted policies, as `omega run` and `omega chat` apply them: when
 * `env` has no own policy store variable and `<root>/.omega/context-repair-policy-records.json` exists, that
 * file, plus `<root>/.omega/contexts.json` when it exists and `env` names no context store. An explicit value
 * wins, and an empty one applies no policy. `{}` when there is nothing to add. A records file that cannot be read
 * or parsed would fail every run, so it adds nothing and `warn` gets one line naming it (never its contents).
 */
export function studioProjectContextRepairPolicyEnv(
  env: NodeJS.ProcessEnv, root: string, warn: (line: string) => void = () => undefined
): Readonly<Record<string, string>> {
  if (Object.hasOwn(env, STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV)) return {};
  const records = path.resolve(root, ".omega", "context-repair-policy-records.json");
  if (!existsSync(records)) return {};
  try {
    JSON.parse(readFileSync(records, "utf8"));
  } catch (error) {
    const reason = error instanceof SyntaxError ? jsonParseReason(error) : String((error as NodeJS.ErrnoException).code ?? "unreadable");
    const shown = path.relative(root, records).split(path.sep).join("/");
    warn(`Context repair policy records at ${shown} could not be read (${reason}); no policy applied.`);
    return {};
  }
  const contexts = path.resolve(root, ".omega", "contexts.json");
  return {
    [STUDIO_CONTEXT_REPAIR_POLICY_RECORD_STORE_ENV]: records,
    ...(!Object.hasOwn(env, STUDIO_CONTEXT_STORE_ENV) && existsSync(contexts) ? { [STUDIO_CONTEXT_STORE_ENV]: contexts } : {})
  };
}

// Hoisted: the warning names the parser's kind of error and its position, or the read error's code, never the records.
import { jsonParseReason } from "../project/parse-error.js";
