// The model keys the env of omega.studio.json gives: one concern. The worker has them, omega dev's own environment has not,
// so the question "has this model a key?" counts them for the project served now. Never a key given this session.

import type { StudioProject } from "../project/types.js";
import type { StudioSessionKeys } from "./session-keys.js";

type Env = Readonly<Record<string, string | undefined>>;

const given = new WeakMap<StudioProject, Env>();
const served = new WeakMap<StudioSessionKeys, StudioProject>();

/** What the worker that loaded `project` said its env gives for the providers' variables. */
export function keepProjectKeys(project: StudioProject, env: Env | undefined): void {
  if (env !== undefined) given.set(project, env);
}

/** From now on `keys` counts what `project` gives (each reload serves another one). */
export function countProjectKeys(keys: StudioSessionKeys, project: StudioProject): void {
  served.set(keys, project);
}

/** `env` with what the served project gives beside it. A variable that `env` has, also an empty one, wins as in the worker. */
export function withProjectKeys(keys: StudioSessionKeys, env: Env): Env {
  const project = served.get(keys),
    own = project === undefined ? undefined : given.get(project);
  if (own === undefined) return env;
  return {
    ...env,
    ...Object.fromEntries(Object.entries(own).filter(([name]) => typeof env[name] !== "string")),
  };
}
