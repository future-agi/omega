import path from "node:path";
import { regExpExec } from "../own-fields.js";

/** The sandbox's refusal of a protected path, up to the path it names (packages/core/src/sandbox.ts). */
export const PROTECTED_PATH_REFUSAL =
  /^Sandbox anti-leak policy forbids (?:command referencing|\w+ of) protected path: /u;

/** Whether a refusal is about one of Omega's own folders: a part of the protected path it names has one of their names. */
export function refusesOwnFolder(reason: string, env: NodeJS.ProcessEnv = process.env): boolean {
  const start = regExpExec(PROTECTED_PATH_REFUSAL, reason)?.[0];
  if (start === undefined) return false;
  const named = reason
    .slice(start.length)
    .split(/ — |\. | \(|\n/u, 1)[0]!
    .trim();
  const own = env["OMEGA_HOME"]?.trim() ?? "";
  const parts = named.split(/[\\/]/u);
  return (
    parts.includes(".omega") || (own !== "" && parts.includes(path.basename(path.resolve(own))))
  );
}
