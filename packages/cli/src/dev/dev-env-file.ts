// The line omega dev prints when a model's key is in the project's .env, a file it does not read by itself: one concern.
// It names the variable and how to start with the file, never a value. The page says the same (studio keys/env-file.ts).

import { lstatSync } from "node:fs";
import path from "node:path";
import { parseEnvFile } from "../cli-env.js";
import { readTextFileSync } from "../json-file.js";
import type { StudioProject } from "@omega/studio";
import {
  credentialNames,
  declaredEnvNames,
  projectModelSpecs,
  VENDOR_CREDENTIALS,
} from "./dev-models.js";

/** The line for the project omega dev serves, with the variables of its own environment and of omega.studio.json. */
export function projectEnvFileLine(
  project: Pick<StudioProject, "entries" | "root" | "source">,
  env: Readonly<Record<string, string | undefined>> = process.env,
): string | undefined {
  if (project.source === "workflow") return undefined; // served with --workflow, which this line does not know
  try {
    return envFileKeyLine(
      projectModelSpecs(project),
      credentialNames(env, declaredEnvNames(project.root)),
      project.root,
    );
  } catch {
    return undefined;
  } // Studio listens already: a hint never keeps the start lines back.
}

/** For the `vendor:model` ids the agents name; `set`: the variables omega dev and the env of omega.studio.json give. */
export function envFileKeyLine(
  specs: readonly string[],
  set: ReadonlySet<string>,
  root: string,
  cwd = process.cwd(),
): string | undefined {
  const missing = specs
    .map(
      (spec) => VENDOR_CREDENTIALS[spec.slice(0, spec.indexOf(":")).toLowerCase()]?.variables ?? [],
    )
    .filter((variables) => !variables.some((name) => set.has(name)))
    .flat();
  if (missing.length === 0) return undefined;
  try {
    const file = path.join(root, ".env"),
      stat = lstatSync(file);
    if (!stat.isFile() || stat.size > 256_000) return undefined;
    const held = parseEnvFile(readTextFileSync(file));
    const name = missing.find((variable) => (held[variable]?.trim() ?? "") !== "");
    const given = typed(path.relative(cwd, file)),
      project = typed(path.relative(cwd, root));
    if (name === undefined || given === undefined || project === undefined) return undefined;
    return `${name} is in this project's .env, which omega dev does not read by itself. To use it, stop and run: omega --env-file ${given} dev${project === "" ? "" : ` --project ${project}`}`;
  } catch {
    return undefined; // no .env, or not readable: nothing to say
  }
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
