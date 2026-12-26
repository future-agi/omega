// The one place the worker applies an env message to its own process environment. The host has already checked a revision
// (spawn.ts validateStudioSessionEnvRevision); this refuses again with the same predicate, so a name the host would not
// write cannot be set or removed here either. Accepted writes are remembered so a bridge child can be started from an
// explicit environment (boundary/bridge-child-environment.ts) instead of the live process.env.

import { studioHostEnvWriteProblem } from "@omega/studio-protocol";

/** Every name the host refuses to write is refused here, NODE_OPTIONS included, whether it is set or removed. */
export function workerEnvWriteProblem(name: string, _platform: NodeJS.Platform = process.platform, sessionKey = false): string | undefined {
  return studioHostEnvWriteProblem(name, { sessionKey });
}

const accepted = new Map<string, string | null>();

/**
 * What core's model routes ask (`packages/core/src/model-key-hint.ts`, the same symbol). A provider made with a key that
 * one given or forgotten this session took the place of sends the key Studio left there instead, so no worker has to be
 * started again for it.
 */
const SESSION_MODEL_KEYS = Symbol.for("omega.studio.sessionModelKeys");

/** Each variable as Studio left it: what the project started with, then this session's keys. Never what its code wrote there. */
const left = new Map<string, string>();
/** What each session key given or forgotten took the place of, oldest first (`""`: nothing). */
const taken: { readonly name: string; readonly before: string }[] = [];
/** What the env of omega.studio.json gives, also where the environment the worker was started with won. */
let projectEnv: ReadonlyMap<string, string> = new Map();

/**
 * Once the project's env is in place and before its first import: from here on, the providers it makes follow the keys of
 * this session. `fromProject` is what the env of omega.studio.json gives: a key forgotten this session makes it count again.
 */
export function followSessionModelKeys(fromProject: ReadonlyMap<string, string> = new Map()): void {
  projectEnv = fromProject;
  left.clear();
  taken.length = 0;
  for (const [name, value] of Object.entries(process.env)) if (value !== undefined) left.set(name, value);
  (globalThis as unknown as Record<symbol, typeof sessionModelKeys>)[SESSION_MODEL_KEYS] = sessionModelKeys;
}

/** What the env of omega.studio.json gives for these variables: only this process has it, and the page asks whether a model has a key. */
export function workerProjectEnv(names: readonly string[]): Record<string, string> | undefined {
  const own = names.flatMap((name) => projectEnv.has(name) ? [[name, projectEnv.get(name)!] as const] : []);
  return own.length === 0 ? undefined : Object.fromEntries(own);
}

/** The key a route that reads `names` in this order finds now, and the ones it found before each change of this session. */
function sessionModelKeys(names: readonly string[]): { readonly now: string; readonly replaced: ReadonlySet<string> } | undefined {
  const values = new Map(names.map((name) => [name, left.get(name)?.trim() ?? ""]));
  const found = (): string => [...values.values()].find((value) => value !== "") ?? "";
  const now = found();
  const replaced = new Set<string>();
  for (let index = taken.length - 1; index >= 0; index -= 1) {
    const { name, before } = taken[index]!;
    if (!values.has(name)) continue;
    values.set(name, before.trim());
    replaced.add(found());
  }
  return replaced.size === 0 ? undefined : { now, replaced };
}

/** Sets (or, with null, removes) variables on `target`. Every name is checked first: a refused one changes nothing. `sessionKeys` admits the exact names AGENTCC_API_KEY and OMEGA_VERTEX_CREDS, for a message from a session key give or forget; `forgotten` names those that are back as they were before a key was given. */
export function applyWorkerEnvValues(values: Readonly<Record<string, string | null>>, target: NodeJS.ProcessEnv = process.env, sessionKeys = false, forgotten: readonly string[] = []): void {
  for (const name of Object.keys(values)) {
    const problem = workerEnvWriteProblem(name, process.platform, sessionKeys);
    if (problem !== undefined) throw new Error(`The worker refused an env message: ${problem}.`);
  }
  const session = sessionKeys && target === process.env;
  for (const [name, given] of Object.entries(values)) {
    // null: the key of the session is forgotten and omega dev was started with none, so the project's own one counts.
    const value = given ?? (session ? projectEnv.get(name) : undefined) ?? null;
    if (session) {
      const before = left.get(name) ?? "";
      if (before !== (value ?? "")) taken.push({ name, before });
      left.set(name, value ?? "");
    }
    if (value === null) delete target[name]; else target[name] = value;
    if (target === process.env) accepted.set(name, value);
    if (session && given !== null && !forgotten.includes(name)) typed.add(name); else if (session) typed.delete(name);
  }
}

/** The writes this worker accepted so far: a string sets the name, null removes it. */
export function workerSessionEnvironment(): Record<string, string | null> {
  return Object.fromEntries(accepted);
}

const typed = new Set<string>();

/** The variables that hold a key typed into Studio now. One that was forgotten again is not among them, also when the shell's own key is back. */
export function workerTypedKeys(): ReadonlySet<string> {
  return typed;
}
