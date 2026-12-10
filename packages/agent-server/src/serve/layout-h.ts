import { discoverStudioProject } from "@omega/studio";
import { BRIDGE_CHILD_GID_VARIABLE, BRIDGE_CHILD_UID_VARIABLE, bridgeChildOwner, bridgeHostConfiguration, type BridgeChildOwner } from "@omega/studio-adapter-bridge";

// Census of every path under serve that runs project code or starts a bridge, ASGI or Python child, for Layout H. Hand-off: the
// child starts under the configured identity. Refused: the start fails with the quoted message. Host: runs no project code.
// Hand-off:
//   studio-adapter-bridge process.ts startBridgeProcess (setpriv with the child uid and gid); kind.ts:111 startBridge (it calls startBridgeProcess at :133), from studio
//   boundary/protected-project-loader.ts:447 (Python and Node bridges, graphs, tools, hooks); runtimes.ts:13 runs inside an already
//   started child; asgi.ts:14 startAsgiApplication, called by serve/mounts/custom.ts with the host configuration (ASGI mounts, http.app).
//   serve/auth/python-auth.ts:148 startPythonAuth, the one start of every tenant-Python auth worker: line 184 startHandOffProcess (studio-adapter-bridge
//   process.ts:707). It shares with startBridgeProcess only the preflight (handOffPreflight: the host self-check, the setpriv check, data directory
//   preparation), the setpriv spawn as the child and the per-child status check (spawnHandOff, process.ts:673); the lifecycle handle (group kill,
//   the kill-failure refusal of further starts) is startHandOffProcess's own, and startBridgeProcess keeps its own handle.
//   Its callers, each given the owner, data root and host configuration (project-auth.ts pythonAuthHandOff):
//   manifest `auth.py` (project-auth.ts:74), langgraph.json `auth.path` (langgraph-auth.ts:52, reached from project-auth.ts:54 and :64). No reload, watch or
//   restart route starts one: a dead worker is started again only inside startPythonAuth (bounded, the same hand-off), and a deployment data
//   erase stops it with the bridge children. The interpreter is OMEGA_AUTH_PYTHON from the host configuration (absolute) or <root>/.venv/bin/python,
//   run by setpriv as the child and not probed by the host; a start the hand-off cannot make is refused with the existing Python auth message.
//   Environment: a graph child and an auth worker are built by one builder (studio-adapter-bridge process.ts projectChildEnvironment): the host's
//   base names, the project's own values, and a declared name's server value only when OMEGA_BRIDGE_ENV_PASSTHROUGH lists it (empty by default here).
// Refused under Layout H:
//   studio worker/spawn.ts:272 code worker (JS and TS project code), refused before StudioWorkerHost.start in serve/agent-server.ts
//   for a project that declares module or JSON entries, "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.";
//   a failed discovery counts as a refusal there (fail closed);
//   the same worker, on every start: studio worker/protected-entries.ts loadWorkerProject calls refuseHostCodeUnderLayoutH
//   (worker/layout-h.ts) right after discovery and before the notice, the project env or any import; the load's first discovery,
//   withProjectCoreEntries (worker/project-core-entry-scope.ts), makes the same call before the project-core import that announceSecrets reaches.
//   A half-set or malformed child uid/gid pair refuses the start in serve (layoutHDecision, before any import or spawn) and in that worker call,
//   with one fixed message; neither set, or the host's own ids, is not Layout H. That covers the restart route
//   (worker/host.ts exited() -> startWorker("crash") -> startWorkerGeneration -> spawn.ts), where the new worker re-discovers the
//   root manifest and a module or JSON entry added since the start would otherwise run as the host. The worker decides from its own
//   OMEGA_BRIDGE_CHILD_UID/GID or from OMEGA_LAYOUT_H_CHILD_IDENTITY=1, which serve sets from the one decision below;
//   serve/mounts/custom.ts importUserModule (JS routes, middleware, lifespan), "Custom JS routes and middleware are not supported on shared hosting yet. This deployment runs Python projects only.";
//   serve/auth/project-auth.ts importUserModule (JS auth), "JS auth is not supported on shared hosting yet. This deployment runs Python projects only.";
//   serve/memory-store-config.ts importUserModule (embedder), "A JS embedder is not supported on shared hosting yet. This deployment runs Python projects only.";
// Host, no project code:
//   studio-adapter-bridge postgres-host.ts provisionBridgePostgres / eraseBridgePostgres (the Postgres provisioning): under Layout H serve never
//   provisions or erases. refuseAdminInPlatformContainer (:181) runs first (admin variables plus OMEGA_BRIDGE_PLATFORM_PROVISIONED=1 is
//   "bridge postgres configuration refused"); then refuseProvisioningUnderLayoutH (:200) refuses OMEGA_BRIDGE_POSTGRES_ADMIN_URI_PATH or
//   OMEGA_BRIDGE_POSTGRES_KEY_PATH with "bridge postgres provisioning refused under Layout H" (BRIDGE_LAYOUT_H_PROVISION_REFUSED, :187), and
//   for provision the marker without the child's URI file (OMEGA_BRIDGE_POSTGRES_URI_PATH) is refused the same way; runHelper (:209) repeats
//   the refusal. The refusal comes before any file read, connection or process, names no path or value, and writes one fixed stderr line.
//   No project code, no interpreter. Hosted, the platform calls provisionDeploymentPostgres (and eraseDeploymentPostgres) from the server-only
//   subpath @omega/studio-adapter-bridge/postgres-provision (not re-exported from the package root) before the container starts, so the
//   container holds no admin path or key (OMEGA_BRIDGE_PLATFORM_PROVISIONED=1 plus the child's own URI path only), and serve passes that file on as-is;
//   off Layout H (the helper route, no child ids), runHelper execFile runs provision_cli.py with argv -I -B <script> <verb> --deployment <id>,
//   and an interpreter that cannot import psycopg answers the fixed "bridge postgres helper interpreter lacks psycopg";
//   studio ui/project-ui.ts:15 (the bundleProjectUi call) -> ui/bundle.ts:83-100 (build with write: false, bundle: true): esbuild parses the project's TSX inside the serve host and never runs it. The plugins are
//   Studio's own (reactPlugin, containmentPlugin, bundle.ts:100); no project esbuild plugin, loader, config module, package.json esbuild key or
//   tsconfig plugin is read or run, so no Layout H refusal is needed (test: ui/bundle-no-project-build-code.test.ts);
//   studio-adapter-bridge process.ts getent (the child's account lookup, process.ts:341-351, called at :439 and :443): a host binary with fixed arguments, no project code;
//   studio-adapter-bridge traces.ts relay, an in-process HTTP server with no child and no import of project files;
//   agent-server deploy/docker-runner.ts:44 and local-docker*.ts run the docker CLI, which runs project code only inside containers;
//   deploy/runtime-source.ts:107 runs pnpm on Omega's own checkout, not on the project; studio module-scope.ts:233,335,427,436,453 run
//   CLI update and deploy helpers on Omega's own checkout and packages, none of them reachable from serve.
// Host configuration, one snapshot and one owner (every process.env read in worker, bridge, ASGI and helper host code that runs after the
// project env could have been applied; "snapshot" reads the boot snapshot, "removed" reads nothing live):
//   serve/agent-server.ts:195 frozenHostConfiguration(startEnv): the ONE configuration and owner of a start, from options.env else process.env;
//   differing child ids in the two sources refuse the start; the same object goes to the worker env (:256), custom mounts (:348) and, through them, ASGI starts;
//   serve/mounts/custom.ts:282 startAsgiApplication hostConfiguration: snapshot (the frozen object; the per-key merge with process.env is removed);
//   studio boundary/protected-project-loader.ts BOOT_HOST_CONFIGURATION: snapshot (bridgeHostConfiguration(process.env) taken when the module
//   loads, before any project env, frozen); the bridge start (hostConfiguration) and the Postgres provisioning's environment read only it;
//   studio boundary/protected-project-loader.ts bridgeDataRoot(...): snapshot (BOOT_DATA_ROOT_ENVIRONMENT, OMEGA_DEPLOY_NAME taken at boot);
//   studio-adapter-bridge process.ts startBridgeProcessWithSeams:815 hostEnvironment: snapshot (bridgeHostEnvironment, postgres-host.ts:79: the host
//   configuration names come only from the given hostConfiguration, not from the bridge's own environment); postgres-host.ts layoutHOwner (:159) and
//   bridgeChildOwner (:91, used at process.ts:816) read that;
//   studio worker/layout-h.ts:21 childIdentityDiffers(environment) in refuseHostCodeUnderLayoutH (default process.env): kept, it decides to refuse, and the host's decision (OMEGA_LAYOUT_H_CHILD_IDENTITY)
//   arrives in the same boot environment; studio worker/worker-runtime.ts:280 applies project env to process.env AFTER the snapshot, so it cannot move it;
//   serde restricted decision: studio-adapter-bridge process.ts:826-829 startBridgeProcessWithSeams reads OMEGA_BRIDGE_SERDE_SINGLE_TENANT
//   (BRIDGE_SERDE_SINGLE_TENANT_VARIABLE, postgres-host.ts:32) from options.hostConfiguration only: snapshot. The child is restricted unless the value is "1",
//   and a hand-off child or a platform-provisioned deployment stays restricted either way; the result reaches the child as OMEGA_BRIDGE_SERDE_RESTRICTED
//   (process.ts:278). A direct caller of createCustomMount that gives neither hostConfiguration nor hostEnvironment takes bridgeHostConfiguration(process.env)
//   at mount creation (serve/mounts/custom.ts:166); serve always gives the frozen object, so that fallback is outside the server's path.
// Out of scope, CLI developer commands: cli hub/hub-runner.ts:133,164 (spawn with the caller's env), cli chat/tui-sim-fixture-tools.ts:219 (spawnSync, inherits process.env), cli dev/dev-start.ts:111-113 (process.env reads).
/**
 * Layout H: the host's configuration names a child uid and gid (OMEGA_BRIDGE_CHILD_UID/GID) other than the host's own. Bridge
 * children then start under that identity (startBridgeProcess). True when it does, with the helpers the bridge itself uses.
 */
export function layoutHChildIdentity(environment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const owner = bridgeChildOwner(bridgeHostConfiguration(environment));
  return owner !== undefined && (owner.uid !== process.getuid?.() || owner.gid !== process.getgid?.());
}

/**
 * The one Layout H decision of a server start: the child ids name another identity in options.env (else process.env), the environment
 * the bridges are given, or in process.env itself (so a server never takes a looser path than the process it runs in). A half-set or
 * malformed pair in either environment refuses the start before any import or spawn; neither set, or the host's own ids, is not Layout H.
 * Every check of the start takes this value.
 */
export function layoutHDecision(startEnvironment: Readonly<Record<string, string | undefined>> = process.env): boolean {
  const named = (environment: Readonly<Record<string, string | undefined>>): boolean => {
    try { return layoutHChildIdentity(environment); }
    catch { throw layoutHRefusal("child identity", LAYOUT_H_IDENTITY_REFUSAL); }
  };
  return named(process.env) || named(startEnvironment);
}

/** What one start decides about the host: the one configuration, its one owner and the one Layout H decision. */
export interface ServeHostConfiguration {
  /** bridgeHostConfiguration of the start environment, with the child ids of process.env when the start environment has none. Frozen. */
  readonly configuration: Readonly<Record<string, string>>;
  /** The child identity the configuration names, when it names one. */
  readonly owner: BridgeChildOwner | undefined;
  /** True when the owner is another identity than this process's. */
  readonly layoutH: boolean;
}

export const LAYOUT_H_ID_SOURCES_REFUSAL = "OMEGA_BRIDGE_CHILD_UID and OMEGA_BRIDGE_CHILD_GID differ between the process environment and the start environment";

/**
 * The ONE host configuration and ONE owner of a server start, from `startEnvironment` (options.env, else process.env). The child ids of
 * process.env fill in when the start environment names none; when both name ids and they differ the start is refused. The result is
 * frozen: the worker's environment, custom (ASGI) mounts and the Postgres helper all take this object, with no per-key mix.
 */
export function frozenHostConfiguration(startEnvironment: Readonly<Record<string, string | undefined>> = process.env): ServeHostConfiguration {
  const fromStart = bridgeHostConfiguration(startEnvironment), fromProcess = bridgeHostConfiguration(process.env);
  const ids = [BRIDGE_CHILD_UID_VARIABLE, BRIDGE_CHILD_GID_VARIABLE];
  if (ids.some(name => fromStart[name] !== undefined && fromProcess[name] !== undefined && fromStart[name] !== fromProcess[name])) {
    throw layoutHRefusal("start environment", LAYOUT_H_ID_SOURCES_REFUSAL);
  }
  // A half-set or malformed pair in either source refuses the start here, before any import or spawn, so a server never takes a looser path than the process it runs in.
  for (const source of [fromStart, fromProcess]) {
    try { bridgeChildOwner(source); } catch { throw layoutHRefusal("child identity", LAYOUT_H_IDENTITY_REFUSAL); }
  }
  const configuration: Record<string, string> = { ...fromStart };
  if (ids.every(name => fromStart[name] === undefined)) for (const name of ids) if (fromProcess[name] !== undefined) configuration[name] = fromProcess[name];
  const owner = bridgeChildOwner(configuration);
  return Object.freeze({
    configuration: Object.freeze(configuration), owner,
    layoutH: owner !== undefined && (owner.uid !== process.getuid?.() || owner.gid !== process.getgid?.())
  });
}

/** The worker's environment name for the decision (studio worker/layout-h.ts STUDIO_LAYOUT_H_VARIABLE). */
export const LAYOUT_H_WORKER_VARIABLE = "OMEGA_LAYOUT_H_CHILD_IDENTITY";

/** A Layout H refusal: its fixed message reaches the startup error as it is (the callers' own catch blocks pass it on). */
export class LayoutHRefusal extends Error {}

/** One stderr line naming the path class only (no paths, no file contents), then the refusal with its fixed message. */
export function layoutHRefusal(pathClass: string, message: string): LayoutHRefusal {
  process.stderr.write(`Layout H refused ${pathClass}: ${message}\n`);
  return new LayoutHRefusal(message);
}

export const LAYOUT_H_IDENTITY_REFUSAL =
  "per-deployment child identity is half set or malformed: OMEGA_BRIDGE_CHILD_UID and OMEGA_BRIDGE_CHILD_GID must both be set to whole numbers";
export const LAYOUT_H_JS_WORKER_REFUSAL = "JS and TS project code is not supported on shared hosting yet. This deployment runs Python projects only.";
export const LAYOUT_H_CUSTOM_JS_REFUSAL = "Custom JS routes and middleware are not supported on shared hosting yet. This deployment runs Python projects only.";
export const LAYOUT_H_JS_AUTH_REFUSAL = "JS auth is not supported on shared hosting yet. This deployment runs Python projects only.";
export const LAYOUT_H_JS_EMBEDDER_REFUSAL = "A JS embedder is not supported on shared hosting yet. This deployment runs Python projects only.";

/**
 * The Studio code worker imports a project's JS and TS modules in a process started as the host, which cannot take the child
 * identity. Under Layout H (`layoutH`, the one decision of this start) it is not started for a project that declares such code (a
 * module or JSON entry); a project of Python bridges only (langgraph.json or a bridge command) needs no project code in the host and
 * starts as before. A project Studio cannot read is refused too: nothing says it declares no code. Reads the manifest only; nothing
 * of the project is imported. The worker repeats the check in its own load (studio worker/layout-h.ts) for every later generation.
 */
export function refuseJsWorkerUnderLayoutH(projectPath: string, layoutH: boolean): void {
  if (!layoutH) return;
  let declarations: readonly unknown[];
  try { declarations = discoverStudioProject(projectPath).declarations; }
  catch { throw layoutHRefusal("studio code worker", LAYOUT_H_JS_WORKER_REFUSAL); }
  if (declarations.some(item => (item as { type?: string }).type === "module" || (item as { type?: string }).type === "json")) {
    throw layoutHRefusal("studio code worker", LAYOUT_H_JS_WORKER_REFUSAL);
  }
}
