// Test-only fork plan for G1 fixtures. Use the production B2 classifier and packet encoder;
// never invent a worker capability, admit a third root, or put an executable flag in a packet.
// The caller supplies its minimal fixture environment and explicit startup inputs. A refusal
// escapes before fork; only an actual StudioLaunchRefusal may be asserted as a launch refusal.
import { pathToFileURL } from "node:url";
import { encodeBootstrapArgument } from "../dist/boundary/policy.js";
import {
  StudioLaunchRefusal, canonicalStartupToken, classifyNodeOptions, classifyStartupArgv,
  rebuildNodeOptions, startupEnvironmentValue, validateStartup
} from "../dist/worker/launch-policy.js";
// installed-runtime, native-launch and spawn reach package imports (@omega/studio-protocol). A fixture process started
// with --conditions=types would resolve those to declaration files before B2's launch check could refuse the condition,
// so they load only AFTER validateStartup accepts the raw startup inputs (review P2, c26-b2-integration fixtures).

export function isFixtureLaunchRefusal(error) {
  return error instanceof StudioLaunchRefusal;
}

export async function fixtureWorkerPlan(workerFile, root, { execArgv = [], env, generation = 1 }) {
  // Raw sources are checked BEFORE canonicalization; rebuilding never hides a preload.
  const rawNodeOptions = startupEnvironmentValue(env, "NODE_OPTIONS", "fork", "supplied.NODE_OPTIONS");
  validateStartup({
    stage: "fork", inheritedExecArgv: [], explicitExecArgv: execArgv,
    inheritedNodeOptions: undefined, suppliedNodeOptions: rawNodeOptions, effectiveNodeOptions: rawNodeOptions
  });
  const [{ resolveInstalledRuntime, studioProjectRoot }, { studioBootstrapPacket }, { studioWorkerEnvironment }] = await Promise.all([
    import("../dist/worker/installed-runtime.js"), import("../dist/worker/native-launch.js"), import("../dist/worker/spawn.js")
  ]);
  const explicit = classifyStartupArgv(execArgv, "fork", "options.execArgv");
  const fromNodeOptions = classifyNodeOptions(rawNodeOptions, "fork", "effective.NODE_OPTIONS");
  const actualArgv = Object.freeze(explicit.map(canonicalStartupToken));
  const actualEnv = studioWorkerEnvironment(env);
  const nodeOptions = rebuildNodeOptions(fromNodeOptions);
  if (nodeOptions !== undefined) actualEnv.NODE_OPTIONS = nodeOptions;
  // The worker's own installed package determines the runtime root, exactly as in spawn.ts.
  // Workspace builds use their real workspace; installed bundles use their own package only.
  const installed = resolveInstalledRuntime(pathToFileURL(workerFile), workerFile);
  const projectRoot = studioProjectRoot({ kind: "project", path: root });
  if (projectRoot === undefined) throw new Error("fixture-project-root-missing");
  const packet = studioBootstrapPacket({
    generation, projectRoot, installedRuntimeDir: installed.installedRuntimeRoot,
    permittedStartupTokens: [...new Set([...explicit, ...fromNodeOptions].map(canonicalStartupToken))],
    inspect: false
  });
  const startup = Object.freeze({
    execArgv: actualArgv, nodeOptions: actualEnv.NODE_OPTIONS ?? "",
    preserveSymlinks: actualEnv.NODE_PRESERVE_SYMLINKS ?? "",
    preserveSymlinksMain: actualEnv.NODE_PRESERVE_SYMLINKS_MAIN ?? ""
  });
  return Object.freeze({
    file: installed.bootstrapRealpath, args: Object.freeze([encodeBootstrapArgument(packet)]),
    execArgv: actualArgv, env: Object.freeze(actualEnv), startup
  });
}
