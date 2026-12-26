// A model key in the project's .env, a file omega dev does not read by itself: how to start with it. One concern.

import { lstatSync, readFileSync } from "node:fs";
import path from "node:path";
import { parseDotenv } from "../project/env.js";

/**
 * `omega --env-file .env dev`, as typed where omega dev runs, when the .env of the project holds one of `variables`; else
 * undefined. Only names are looked for: no value leaves this function.
 */
export function envFileSetup(
  root: string,
  variables: readonly string[],
  cwd = process.cwd(),
): string | undefined {
  const file = path.join(root, ".env");
  try {
    const stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 256_000) return undefined;
    const held = parseDotenv(readFileSync(file, "utf8"));
    if (!variables.some((name) => (held[name]?.trim() ?? "") !== "")) return undefined;
  } catch {
    return undefined;
  }
  const given = typed(path.relative(cwd, file)),
    project = typed(path.relative(cwd, root));
  return given === undefined || project === undefined
    ? undefined
    : `omega --env-file ${given} dev${project === "" ? "" : ` --project ${project}`}`;
}

/**
 * A path as a shell takes it, quoted where it must be. Undefined for one that no shell takes as it is, also in quotes, that
 * holds a sign that is not to be printed, or that would be read as an option.
 */
function typed(given: string, platform: NodeJS.Platform = process.platform): string | undefined {
  if (given.startsWith("-") || (platform !== "win32" && given.includes("\\"))) return undefined;
  if (/^[\w./\\:@-]*$/u.test(given)) return given;
  return /["`$%!\p{C}\p{Zl}\p{Zp}]/u.test(given) ? undefined : `"${given}"`;
}
