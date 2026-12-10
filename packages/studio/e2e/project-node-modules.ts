// The project layout G1 admits for a project the BUILT `omega dev` of this checkout serves, and the worker startup it
// admits that layout under (src/module-scope.ts importProjectDependency). That omega dev runs the checkout's own native
// ESM worker (dist/worker/worker-main.js), so an entry's @omega/core is G1's workspace route: the project's
// node_modules and its @omega scope are real directories inside the project (projectCoreSlot follows no link on the
// way), @omega/core is ONE link to the canonical checkout core (the instance the worker registered), and the worker's
// startup parses (projectCoreNativeLaunch). The shape of the G1 obligation `trusted-workspace-link`
// (src/project-core-links.fixture.mjs) and of KI-09's linkCheckoutCore (scripts/ki09-g1-packed-layout-red.mjs).
import { lstatSync, mkdirSync, readdirSync, realpathSync, symlinkSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";

const repo = fileURLToPath(new URL("../../../", import.meta.url));
const studioModules = path.join(repo, "packages", "studio", "node_modules");

/**
 * The worker startup inputs G1 reads from the fork environment besides argv (src/worker/spawn.ts). An inherited value
 * belongs to the test runner, not to what a test starts; a test that means one passes it. G1 admits supported Node flags,
 * including named resolution-neutral flags such as a heap size (node-options-startup.test.ts proves one), and Studio's own
 * tsx loader pair when remapping is excluded; every other preload stays refused.
 */
export const WORKER_STARTUP_ENV = /^(NODE_OPTIONS|NODE_PRESERVE_SYMLINKS|NODE_PRESERVE_SYMLINKS_MAIN)$/;

/** `env` without the worker startup inputs. */
export function withoutWorkerStartupEnv(env: NodeJS.ProcessEnv): NodeJS.ProcessEnv {
  return Object.fromEntries(Object.entries(env).filter(([name]) => !WORKER_STARTUP_ENV.test(name)));
}

/**
 * Gives `project` a real node_modules directory holding every package packages/studio/node_modules holds (what the
 * repo's fixture resolves): each scope a real directory, each package one link to its real directory. Entries resolve
 * exactly what they did, and @omega/core is the checkout core the worker registered.
 */
export function linkStudioModules(project: string): void {
  const modules = path.join(project, "node_modules");
  mkdirSync(modules);
  for (const name of readdirSync(studioModules)) {
    if (name.startsWith(".")) continue;
    // The published coordinate is G1's other route, with its own install grammar: never part of this layout.
    if (name === "@future-agi") throw new Error(`setup: ${studioModules} holds ${name}; this layout links only the checkout's packages`);
    const from = path.join(studioModules, name);
    if (!name.startsWith("@")) { symlinkSync(realpathSync(from), path.join(modules, name), "dir"); continue; }
    mkdirSync(path.join(modules, name));
    for (const member of readdirSync(from)) symlinkSync(realpathSync(path.join(from, member)), path.join(modules, name, member), "dir");
  }
  const core = path.join(modules, "@omega", "core");
  if (lstatSync(core, { throwIfNoEntry: false })?.isSymbolicLink() !== true || realpathSync(core) !== realpathSync(path.join(repo, "packages", "core"))) {
    throw new Error(`setup: ${core} is not one link to this checkout's core`);
  }
}
