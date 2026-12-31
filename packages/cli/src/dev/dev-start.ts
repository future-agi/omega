// Starting `omega dev`: start the worker that loads the project (or one --workflow module) and runs its code,
// open the dev store, start the server on the project the worker loaded, watch the project for changes, and
// stop it all on SIGINT, SIGTERM or SIGHUP (a closed terminal). A --workflow module may export its own `store` for core run records; it
// lives in the worker, and the dev store reaches it there.

import { realpathSync, statSync } from "node:fs";
import path from "node:path";
import { deployCommand, parseDeployArgs } from "../deploy-command.js"; import { dockerBinaryMissing } from "../deploy-walk-output.js";
import type { WorkflowRunStore } from "@omega/core";
import {
  chooseStudioTypeScript, discoverStudioProject, loadStudioProject, startStudioServer, studioAuditLocation, StudioDevStore, StudioOriginPolicy, StudioWorkerHost, watchStudioProject,
  workflowModuleSource,
  type StudioDevEvent, type StudioProject, type StudioProjectWatcher, type StudioReloadMode, type StudioServerHandle, type StudioServerOptions, type StudioWorkerTarget,
  type StudioWorkflowFixture
} from "@omega/studio";
import { studioTraceDirectory } from "@omega/studio"; import { watchQueuedRuns } from "./queued-runs-found.js";
import { DEV_RUN_EVENTS, serveDevRoutes, startDevRunEvents, type ServeDevRoutes } from "@omega/agent-server";
import { validateOperatorObservation, type StudioDevArgs } from "./dev-command.js";
import type { DevObservation, ObservationCode, ObservationError } from "./dev-observation.js";
import { ensureOmegaIgnored, projectStudioKey, type StudioProjectKey } from "./dev-key.js";
import { removeStaleStudioOpenPage } from "./dev-open.js";
import { DEFAULT_STUDIO_PORT, startOnFreePort } from "./dev-port.js";
import { queuedRunsFoundLines, queuedRunsLeftLine, retentionFailureLine, tracingChangeLine } from "./dev-print.js";
import { problemLine } from "./dev-human-print.js";
import { servedModelRefusal } from "../model-policy.js";
import { writeStudioTokenFile } from "./token-file.js";


/**
 * What stops omega dev cleanly (store closed, the key file and the forwarding page removed): Ctrl+C, a kill, and
 * SIGHUP, which a closed terminal window sends (without a handler Node exits at once and leaves the page behind).
 */
export const STOP_SIGNALS = ["SIGINT", "SIGTERM", "SIGHUP"] as const;
export interface LoadedStudioWorkflow {
  readonly project: StudioProject;
  readonly fixture: StudioWorkflowFixture;
  /** The module's own `store` export; the dev store keeps core records in it instead of its SQLite file. */
  readonly store?: WorkflowRunStore;
  /** Closes the module's own store, if it exported one. */
  readonly closeStore: () => void | Promise<void>;
}

export interface StudioDevHandle {
  readonly server: StudioServerHandle;
  /** In-memory origin admission owned by this dev session, only when --tunnel is enabled. */
  readonly allowRuntimeOrigin?: (origin: string) => void;
  /** The project directory: where the key, the store and the page Studio opens from live. */
  readonly root: string;
  /** The project's key (dev-key.ts), kept, new or rotated by `--new-key`. */
  readonly key: StudioProjectKey;
  /** The worker running the project's code. */
  readonly worker: StudioWorkerHost;
  close(): Promise<void>;
  readonly wait: Promise<void>;
}

/** The message a --workflow module gets when its one entry cannot be served. */
function workflowModuleProblem(project: StudioProject): string | undefined {
  const entry = project.entries[0]!;
  if (entry.body === undefined) {
    const error = entry.loadError!;
    if (error.code === "export_not_found" || error.code === "kind_mismatch") {
      return "Workflow module must export an AgentWorkflow (or, with an `app` export, a defineWorkflow() result) as `default` or `workflow`.";
    }
    return error.hint === null ? error.message : `${error.message} ${error.hint}`;
  }
  if (entry.body.fixture === undefined) {
    return "A defineWorkflow() result needs an `app` export (createOmega) so its own tools and agents run; or export the AgentWorkflow graph.";
  }
  return undefined;
}

/**
 * One workflow module as a one-entry project, loaded in THIS process; it must load and be runnable. `omega dev`
 * itself loads modules in its worker; this is for callers that want the module's objects in process.
 */
export async function loadStudioWorkflow(modulePath: string, cwd = process.cwd()): Promise<LoadedStudioWorkflow> {
  const { project, modules } = await loadStudioProject(workflowModuleSource(modulePath, cwd));
  const problem = workflowModuleProblem(project);
  if (problem !== undefined) throw new Error(problem);
  const entry = project.entries[0]!;
  const store = modules.get(entry.id)?.store as WorkflowRunStore | undefined;
  if (store === undefined) return { project, fixture: entry.body!.fixture!, closeStore: () => undefined };
  if (typeof store.save !== "function" || typeof store.get !== "function" || typeof store.list !== "function") {
    throw new Error("Workflow module export `store` must implement save(), get(), and list().");
  }
  const closable = store as WorkflowRunStore & { close?: () => void | Promise<void> };
  return { project, fixture: entry.body!.fixture!, store, closeStore: async () => { await closable.close?.(); } };
}

export interface StudioDevStartOptions {
  /** Where omega dev's own lines go (the first authenticated request from each origin, reloads). */
  readonly print?: (line: string) => void;
  /** Node version used by startup preflight; tests inject this without changing the runner Node. */
  readonly nodeVersion?: string;
  /** The cron loop's clock and how often it reads the crons (default Date.now and 1 s), as omega serve takes them. Tests set them. */
  readonly crons?: { readonly clock?: () => number; readonly tickMs?: number };
}

/** A bind address as a URL's host: an IPv6 address in brackets. */
const urlHost = (host: string) => host.includes(":") ? `[${host}]` : host;

/** The project directory (where tsx is looked for) and the directory watched for changes. */
function projectDirectories(args: StudioDevArgs): { readonly root: string; readonly watched: string } {
  if (args.workflowPath !== undefined) return { root: process.cwd(), watched: path.dirname(args.workflowPath) };
  const root = statSync(args.projectPath).isFile() ? path.dirname(args.projectPath) : args.projectPath;
  return { root, watched: root };
}

// Capture operator authority before any await; project code never inherits remote management configuration.
function studioDeployEnvironment() {
  const controlPlane = process.env.OMEGA_STUDIO_DEPLOY_CONTROL_PLANE;
  if (controlPlane === undefined) return { env: process.env };
  const env = Object.freeze({ ...process.env });
  try {
    if (!env.OMEGA_CONTROL_PLANE_TOKEN?.trim()) throw new Error("Missing management authentication");
    parseDeployArgs(["--control-plane", controlPlane], process.cwd(), env);
  }
  catch { throw new Error("Studio deployment configuration is invalid."); }
  const workerEnv = { ...env };
  for (const name of Object.keys(workerEnv)) {
    if (["OMEGA_CONTROL_PLANE_TOKEN", "OMEGA_STUDIO_DEPLOY_CONTROL_PLANE"].includes(name.toUpperCase())) delete workerEnv[name];
  }
  return { controlPlane, env, workerEnv: Object.freeze(workerEnv) };
}
function projectDeploy(args: StudioDevArgs, root: string, config: ReturnType<typeof studioDeployEnvironment>): Pick<StudioServerOptions, "deploy" | "deployTarget" | "deployRefusal"> {
  return args.workflowPath === undefined ? {
    ...(config.controlPlane === undefined ? { deployRefusal: () => dockerBinaryMissing() ? "docker_missing" as const : undefined } : { deployTarget: "self-hosted" as const }),
    deploy: (onDeploy) => deployCommand([...(config.controlPlane === undefined ? ["--local-docker"] : ["--control-plane", config.controlPlane]), "--project", root], {
      // No terminal behind a Studio deploy: it never prompts (a deploy that would drop a recorded secret refuses instead).
      // Its error lines go to the terminal running omega dev (the panel says to look there); none reaches the browser.
      // An observed session's stderr is captured by its host, so there they stay out of it, as before.
      print: () => undefined, env: config.env, isTty: false, onDeploy, dockerMissing: () => dockerBinaryMissing(),
      printError: "operatorObservation" in args ? () => undefined : (line) => { process.stderr.write(`Studio Deploy: ${line}\n`); }
    }) } : {};
}

const nodeVersionRefusals = new WeakSet<object>();
/** Trusted parent preflight refusal, never a worker/transport exception or a message-text match. */
export class StudioTypeScriptNodeVersionRefusal extends Error {
  readonly code = "ERR_STUDIO_TYPESCRIPT_NODE_VERSION";
  constructor(message: string) {
    super(message); this.name = "StudioTypeScriptNodeVersionRefusal"; this.stack = message; Object.freeze(this);
    nodeVersionRefusals.add(this);
  }
  /** Identity check only: delegated proxies/accessors must not escape the observation mask. */
  static is(error: unknown): error is StudioTypeScriptNodeVersionRefusal {
    return typeof error === "object" && error !== null && nodeVersionRefusals.has(error);
  }
}

/** Checks declarations only: never imports entry code or applies manifest env in the parent. */
function checkStudioTypeScriptNode(args: StudioDevArgs, nodeVersion: string = process.versions.node): void {
  let source: ReturnType<typeof discoverStudioProject> | ReturnType<typeof workflowModuleSource>;
  try {
    source = args.workflowPath === undefined
      ? discoverStudioProject(args.projectPath) : workflowModuleSource(args.workflowPath, process.cwd());
  } catch {
    // Discovery failures never become trusted diagnostics, even if they carry the same code.
    return;
  }
  try {
    chooseStudioTypeScript(source.root, nodeVersion, [], source.declarations.flatMap((entry) => entry.type === "module" ? [entry.modulePath] : []));
  } catch (error) {
    if (error instanceof Error && (error as NodeJS.ErrnoException).code === "ERR_STUDIO_TYPESCRIPT_NODE_VERSION") {
      throw new StudioTypeScriptNodeVersionRefusal(error.message);
    }
    // Other resolution failures retain the worker's existing handling (including observation masking).
    // Preflight neither imports code nor replaces any of the worker's authoritative checks.
  }
}

export async function startStudioDev(args: StudioDevArgs, options: StudioDevStartOptions = {}): Promise<StudioDevHandle> {
  // Even explicit undefined/inherited/malformed tuples must refuse, never downgrade.
  if ("operatorObservation" in args) return startObservedStudioDev(args, options);
  checkStudioTypeScriptNode(args, options.nodeVersion);
  const deployment = studioDeployEnvironment();
  const target: StudioWorkerTarget = args.workflowPath !== undefined
    ? { kind: "workflow", modulePath: args.workflowPath, cwd: process.cwd() }
    : { kind: "project", path: args.projectPath };
  const { root, watched } = projectDirectories(args);
  if (ensureOmegaIgnored(root) === "kept-partial") {
    options.print?.("Warning: .omega/.gitignore does not ignore everything in .omega/, so Studio's key and conversations there could be committed to git. Add a line containing * to it.");
  }
  removeStaleStudioOpenPage(root);
  // Files last changed before the worker began loading them are loaded as they are: a late event for one is no change.
  const loadedSince = Date.now();
  const worker = await StudioWorkerHost.start({
    target, root, reload: args.reload, ...(deployment.workerEnv === undefined ? {} : { env: deployment.workerEnv }), ...(args.inspectPort === undefined ? {} : { inspectPort: args.inspectPort }),
    ...(args.pythonDebug === undefined ? {} : { pythonDebug: args.pythonDebug }), contentLane: args.contentLane !== "off", modelRefusal: servedModelRefusal(process.env, undefined, options.print)
  });
  let devStore: StudioDevStore | undefined, stopQueued: (() => void) | undefined;
  let runEvents: { stop(): Promise<void> } | undefined;
  let server: StudioServerHandle | undefined;
  let originPolicy: StudioOriginPolicy | undefined;
  let key: StudioProjectKey; let removeTokenExport: (() => void) | undefined;
  // omega serve's cron and keyed store routes (serveDevRoutes), set once Studio listens: its port is where firings start runs.
  let devRoutes: ServeDevRoutes | undefined;
  try {
    if (args.workflowPath !== undefined) {
      const problem = workflowModuleProblem(worker.project);
      if (problem !== undefined) throw new Error(problem);
    }
    const moduleStore = worker.moduleStore();
    devStore = await StudioDevStore.open({ location: args.storePath, runEvents: DEV_RUN_EVENTS, ...(moduleStore === undefined ? {} : { runs: moduleStore }) });
    // A run that names an https webhook has its callback sent straight there (no setup, unsigned).
    runEvents = startDevRunEvents(devStore, options.print === undefined ? {} : { log: options.print });
    const legacyRuns = await oldRunFile(args.legacyStorePath, root, options.print);
    // One key per project (OD-1 b): a bookmarked tab keeps working when omega dev starts again; --new-key replaces it.
    key = projectStudioKey(root, { rotate: args.newKey });
    const opened = devStore; if (options.print !== undefined) stopQueued = watchQueuedRuns(opened, (found) => { for (const line of queuedRunsFoundLines(found, args.queuedRunsOnRestart)) options.print!(line); });
    // Studio's own port (4191, else the next free one a browser opens) unless --port names one.
    if (Object.hasOwn(args, "tunnel") && args.tunnel === true) {
      originPolicy = new StudioOriginPolicy(args.allowOrigins, (Object.hasOwn(args, "embedOrigins") ? args.embedOrigins : undefined) ?? []);
    }
    const requestedPort = Object.hasOwn(args, "port") ? args.port : undefined;
    server = await startOnFreePort(requestedPort === undefined ? { kind: "default" } : { kind: "exact", port: requestedPort }, (port) => startStudioServer({
      ...projectDeploy(args, root, deployment), dev: worker, devStore: opened, host: args.host, port, token: key.key, disabledRouteGroups: args.disabledRouteGroups, ...devSwarmHub(process.env),
      ...(originPolicy === undefined ? {} : { originPolicy, [VISITOR_DOOR]: true }), allowOrigins: args.allowOrigins, embedOrigins: args.embedOrigins ?? [], contentLane: args.contentLane,
      ...(args.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: args.maxConcurrentRuns }),
      ...(args.queuedRunsOnRestart === undefined ? {} : { queuedRunsOnRestart: args.queuedRunsOnRestart }),
      ...(options.print === undefined ? {} : {
        onAuthenticatedOrigin: (origin: string) => options.print!(`Studio: first authenticated request from ${origin}`),
        onRetentionFailure: (error: unknown) => options.print!(retentionFailureLine(error))
      }),
      ...(legacyRuns === undefined ? {} : { legacyRuns }),
      // After Studio's gate (loopback Host and Origin, the project key), before its own routes.
      beforeRoutes: (req, res, pathname, redact) => devRoutes?.handle(req, res, pathname, redact) ?? false
    }));
    const studio = server;
    const crons = Object.hasOwn(options, "crons") ? options.crons : undefined;
    devRoutes = serveDevRoutes({
      devStore: opened, project: () => worker.project, projectRoot: root, studio: { host: urlHost(args.host), port: studio.port, token: key.key },
      ...(crons === undefined ? {} : { crons }),
      onError: (error) => options.print?.(`omega dev: a cron firing did not start a run: ${error instanceof Error ? error.message : String(error)}`)
    });
    // Opt-in only: the key otherwise lives in .omega/studio.key and the printed link.
    if (args.tokenFile !== undefined) removeTokenExport = writeStudioTokenFile(args.tokenFile, server.token);
    if (requestedPort === undefined && server.port !== DEFAULT_STUDIO_PORT) {
      options.print?.(`Port ${DEFAULT_STUDIO_PORT} is in use; Studio is on ${server.port}`);
    }
  } catch (error) {
    // A start that fails after the server listens (the token file cannot be written) stops serving first:
    // nothing may answer over a store that is about to close. Each step runs even when one before it fails.
    const cleanupErrors: unknown[] = [];
    for (const step of [() => devRoutes?.stop(), () => server?.close(), () => removeTokenExport?.(), () => runEvents?.stop(), () => devStore?.close(), () => worker.close()]) {
      try { await step(); } catch (cleanupError) { cleanupErrors.push(cleanupError); }
    }
    if (cleanupErrors.length > 0) throw new AggregateError([error, ...cleanupErrors], "Studio startup and store cleanup failed");
    throw error;
  }
  const store = devStore;
  const stopRunEvents = runEvents!;
  const serving = server;
  const routes = devRoutes!;
  // The start lines say whether the code traces; a new worker (a save, or a restart after a crash) may change it.
  let tracing = worker.tracing();
  // Entries that did not load in the project the worker last loaded: a save that makes one load again says so.
  // A worker that cannot load the project at all keeps the last project, so this stays as it was until one does.
  let failing = failingEntryIds(worker.project);
  const stopLines = options.print === undefined ? undefined : worker.subscribe(({ event }) => {
    if (event.kind === "studio.worker.reloaded") {
      // The host installs the new project before it says so: worker.project is the one this event reports on.
      const project = worker.project;
      for (const line of devReloadedLines(event, project, failing)) options.print!(line);
      failing = failingEntryIds(project);
    } else {
      const line = devEventLine(event, args.reload);
      if (line !== undefined) options.print!(line);
    }
    if (event.kind === "studio.worker.reloaded" && worker.tracing() !== tracing) {
      tracing = worker.tracing();
      options.print!(tracingChangeLine(tracing));
    }
  });
  // Studio's own files may sit inside the project (--store and its audit trail beside it, --token-file): writing
  // them never reloads.
  const watcher: StudioProjectWatcher | undefined = args.reload === "off" ? undefined : watchStudioProject({
    root: watched, since: loadedSince, ignoredFiles: [args.storePath, studioAuditLocation(args.storePath), args.legacyStorePath, args.tokenFile],
    ignore: insideStoreSidecars(watched, args.storePath), // The store's sidecars (traces, datasets, experiments), written beside it.
    onChange: withoutReloadLoops(watched, (files) => worker.reload(files), (line) => options.print?.(line))
  });
  let resolveWait!: () => void;
  let rejectWait!: (error: unknown) => void;
  const wait = new Promise<void>((resolve, reject) => { resolveWait = resolve; rejectWait = reject; });
  // Callers may use close() without awaiting wait; both expose shutdown failures.
  void wait.catch(() => undefined);
  let closePromise: Promise<void> | undefined;
  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    closePromise = (async () => {
      for (const signal of STOP_SIGNALS) process.off(signal, stop);
      watcher?.close();
      stopLines?.(); stopQueued?.();
      if (serving.ownedQueuedRunCount > 0) options.print?.(queuedRunsLeftLine(serving.ownedQueuedRunCount, args.queuedRunsOnRestart));
      // A failed bounded shutdown can leave an in-flight store operation. Do not dispose
      // that store underneath it; surface the incomplete shutdown through close and wait.
      removeTokenExport?.();
      // The cron loop fires nothing more once omega dev stops; firings already starting settle first.
      await routes.stop();
      await serving.close();
      await stopRunEvents.stop();
      store.close();
      await worker.close();
    })();
    void closePromise.then(resolveWait, rejectWait);
    return closePromise;
  };
  const stop = () => { stopHandling(STOP_SIGNALS, stop); void close().catch(() => undefined); };
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  const runtimeOrigins = originPolicy;
  return { server: serving, root, key, worker, close, wait,
    ...(runtimeOrigins === undefined ? {} : { allowRuntimeOrigin: (origin: string) => {
      if (closePromise !== undefined) throw new Error("Cannot admit an origin after Studio starts closing.");
      runtimeOrigins.allowRuntime(origin);
    } }) };
}

// Separate path intentionally preserves the default start/options/error/cleanup body above.
async function startObservedStudioDev(args: StudioDevArgs, _options: StudioDevStartOptions): Promise<StudioDevHandle> {
  let tuple: ReturnType<typeof validateOperatorObservation>;
  try {
    const descriptor = Object.getOwnPropertyDescriptor(args, "operatorObservation");
    tuple = validateOperatorObservation(descriptor !== undefined && "value" in descriptor ? descriptor.value : undefined, args.host, args.tokenFile);
  } catch {
    process.exitCode = 1;
    const error = Object.assign(new Error("OBS_OPTIONS_REFUSED"), { code: "OBS_OPTIONS_REFUSED" }); error.stack = error.code; throw Object.freeze(error);
  }
  // Invalid observation options still refuse first; the floor is checked before transport or worker startup.
  checkStudioTypeScriptNode(args, _options.nodeVersion);
  const deployment = studioDeployEnvironment();
  let runtime: typeof import("./dev-observation.js");
  try { runtime = await import("./dev-observation.js"); }
  catch {
    process.exitCode = 1;
    const error = Object.assign(new Error("OBS_TRANSPORT_REFUSED"), { code: "OBS_TRANSPORT_REFUSED" }); error.stack = error.code; throw Object.freeze(error);
  }
  const { prepareDevObservation, observationError, ObservationError: Refusal } = runtime;
  let observation: DevObservation | undefined;
  let worker: StudioWorkerHost | undefined;
  let store: StudioDevStore | undefined;
  let runEvents: { stop(): Promise<void> } | undefined;
  let server: StudioServerHandle | undefined;
  let devRoutes: ServeDevRoutes | undefined;
  let originPolicy: StudioOriginPolicy | undefined;
  let watcher: StudioProjectWatcher | undefined;
  let unsubscribe: (() => void) | undefined;
  let key: StudioProjectKey | undefined;
  let root = "";
  let failure: ObservationError | undefined;
  let stopping = false;
  let finishStartup!: () => void;
  const startup = new Promise<void>((resolve) => { finishStartup = resolve; });
  let resolveWait!: () => void, rejectWait!: (error: unknown) => void;
  const wait = new Promise<void>((resolve, reject) => { resolveWait = resolve; rejectWait = reject; });
  void wait.catch(() => undefined);
  let closePromise: Promise<void> | undefined;
  const fail = (error: unknown, code: ObservationCode = "OBS_TRANSPORT_REFUSED"): ObservationError => {
    failure ??= observation?.fail(error, code) ?? observationError(error, code);
    process.exitCode = 1; queueMicrotask(() => { void close().catch(() => undefined); }); return failure;
  };
  const healthy = () => {
    observation?.assertHealthy(); if (failure !== undefined) throw failure;
    if (stopping) throw new Refusal("OBS_SHUTDOWN_REFUSED");
  };
  const close = (): Promise<void> => {
    if (closePromise !== undefined) return closePromise;
    stopping = true; observation?.cancelPending();
    closePromise = Promise.resolve().then(async () => {
      // Startup assigns late resources before releasing this gate, including after a refusal.
      await startup;
      const steps: Array<() => unknown> = [
        () => { for (const signal of STOP_SIGNALS) process.off(signal, stop); },
        () => watcher?.close(), () => unsubscribe?.(), () => devRoutes?.stop(), () => server?.close(),
        () => worker?.close(), // joins pending start/reload/stop and clean terminal transport
        () => runEvents?.stop(), () => store?.close(), () => observation?.close()
      ];
      for (const step of steps) {
        const [result] = await Promise.allSettled([Promise.resolve().then(step)]);
        if (result!.status === "rejected") fail(result!.reason, "OBS_SHUTDOWN_REFUSED");
      }
      if (observation?.failure !== undefined) failure ??= observation.failure;
      if (failure !== undefined) { process.exitCode = 1; throw failure; }
    });
    void closePromise.then(resolveWait, rejectWait); return closePromise;
  };
  const stop = () => { stopHandling(STOP_SIGNALS, stop); void close().catch(() => undefined); };
  for (const signal of STOP_SIGNALS) process.on(signal, stop);
  try {
    const target: StudioWorkerTarget = args.workflowPath !== undefined
      ? { kind: "workflow", modulePath: args.workflowPath, cwd: process.cwd() } : { kind: "project", path: args.projectPath };
    observation = await prepareDevObservation(tuple, args.workflowPath === undefined ? args.projectPath : process.cwd());
    root = observation.projectRoot;
    ensureOmegaIgnored(root);
    removeStaleStudioOpenPage(root);
    const watched = args.workflowPath === undefined ? root : path.dirname(args.workflowPath);
    observation.setShutdown(() => { void close().catch(() => undefined); }); healthy();
    const loadedSince = Date.now();
    worker = await StudioWorkerHost.start({ target, root, reload: args.reload, ...(deployment.workerEnv === undefined ? {} : { env: deployment.workerEnv }),
      ...(args.inspectPort === undefined ? {} : { inspectPort: args.inspectPort }), ...(args.pythonDebug === undefined ? {} : { pythonDebug: args.pythonDebug }), contentLane: args.contentLane !== "off", observation: observation.options, modelRefusal: servedModelRefusal(process.env, () => undefined) }); // its host captures stderr
    const host = worker;
    // Independent of print: a PREENTRY reload refusal can precede carrier construction.
    unsubscribe = host.subscribe(({ event }) => {
      if (event.kind === "studio.worker.failed" || event.kind === "studio.worker.exited") fail(new Refusal("OBS_TRANSPORT_REFUSED"));
    });
    healthy();
    // The normal listing prints entry load errors. Refuse before that output path,
    // rather than forwarding arbitrary delegated exception text during observation.
    if (host.project.entries.some((entry) => entry.loadError !== undefined)) throw new Refusal("OBS_TRANSPORT_REFUSED");
    if (args.workflowPath !== undefined && workflowModuleProblem(host.project) !== undefined) throw new Refusal("OBS_TRANSPORT_REFUSED");
    const moduleStore = host.moduleStore(); healthy();
    store = await StudioDevStore.open({ location: args.storePath, runEvents: DEV_RUN_EVENTS, ...(moduleStore === undefined ? {} : { runs: moduleStore }) });
    runEvents = startDevRunEvents(store, { log: () => undefined }); // observation prints nothing of its own
    healthy(); const opened = store;
    const legacyRuns = await oldRunFile(args.legacyStorePath, root); healthy();
    // Unchanged authoritative project key behavior; never a copy of observation or pipe bytes.
    key = projectStudioKey(root, { rotate: args.newKey }); healthy(); const projectKey = key;
    if (Object.hasOwn(args, "tunnel") && args.tunnel === true) {
      originPolicy = new StudioOriginPolicy(args.allowOrigins, (Object.hasOwn(args, "embedOrigins") ? args.embedOrigins : undefined) ?? []);
    }
    const requestedPort = Object.hasOwn(args, "port") ? args.port : undefined;
    server = await startOnFreePort(requestedPort === undefined ? { kind: "default" } : { kind: "exact", port: requestedPort }, (port) => {
      healthy(); // also checked on every free-port attempt, not only before its await
      return startStudioServer({ ...projectDeploy(args, root, deployment), dev: host, devStore: opened, host: "127.0.0.1", port, token: projectKey.key, beforeListen: healthy,
        disabledRouteGroups: args.disabledRouteGroups, ...devSwarmHub(process.env), ...(originPolicy === undefined ? {} : { originPolicy, [VISITOR_DOOR]: true }), allowOrigins: args.allowOrigins, embedOrigins: args.embedOrigins ?? [], contentLane: args.contentLane,
        ...(args.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: args.maxConcurrentRuns }),
        ...(args.queuedRunsOnRestart === undefined ? {} : { queuedRunsOnRestart: args.queuedRunsOnRestart }), ...(legacyRuns === undefined ? {} : { legacyRuns }),
        // omega serve's cron and keyed store routes, after Studio's gate, as in the unobserved start.
        beforeRoutes: (req, res, pathname, redact) => devRoutes?.handle(req, res, pathname, redact) ?? false });
    });
    healthy();
    const crons = Object.hasOwn(_options, "crons") ? _options.crons : undefined;
    devRoutes = serveDevRoutes({ devStore: opened, project: () => host.project, projectRoot: root, studio: { host: "127.0.0.1", port: server.port, token: projectKey.key },
      ...(crons === undefined ? {} : { crons }) });
    healthy();
    watcher = args.reload === "off" ? undefined : watchStudioProject({ root: watched, since: loadedSince,
      ignoredFiles: [args.storePath, studioAuditLocation(args.storePath), args.legacyStorePath], ignore: insideStoreSidecars(watched, args.storePath),
      onChange: async (files) => {
        try { healthy(); await host.reload(files); healthy(); }
        catch (error) { throw fail(error); }
      }
    });
    healthy();
  } catch (error) { fail(error); }
  finally { finishStartup(); }
  // No await between the final sticky check and returning the handle.
  if (failure !== undefined || observation?.failure !== undefined || stopping) {
    await close().catch(() => undefined);
    throw failure ?? observation?.failure ?? new Refusal("OBS_SHUTDOWN_REFUSED");
  }
  const runtimeOrigins = originPolicy;
  return { server: server!, root, key: key!, worker: worker!, close, wait,
    ...(runtimeOrigins === undefined ? {} : { allowRuntimeOrigin: (origin: string) => {
      healthy(); runtimeOrigins.allowRuntime(origin);
    } }) };
}

/** What omega dev prints when its worker reloads, exits, cannot load the project or keeps exiting. */
export function devEventLine(event: StudioDevEvent, reload: StudioReloadMode = "restart"): string | undefined {
  switch (event.kind) {
    case "studio.worker.reloading": return `Reloading: ${event.files.slice(0, 3).join(", ")}${event.files.length > 3 ? ", …" : ""} changed`;
    case "studio.worker.reloaded": return event.reason === "crash"
      ? `Studio started a new worker (pid ${event.pid}); interrupted runs can be continued`
      : `Reloaded (worker pid ${event.pid})${event.changedEntries.length === 0 ? "" : `; changed: ${event.changedEntries.join(", ")}`}`;
    case "studio.worker.exited": return `Studio's worker (pid ${event.pid}) exited (${event.signal ?? `code ${event.code}`})`;
    case "studio.worker.failed": return event.failure === "crashes"
      ? `Studio's worker is not running: ${event.problem}. ${reload === "off" ? "Restart omega dev" : "Save a file"} to start it again`
      : `Studio's worker could not load the project: ${sentence(event.problem)} ${reload === "off"
        ? "Fix it and restart omega dev." : "Fix it and save; Studio tries again on the next save."}`;
    default: return undefined;
  }
}

/**
 * What omega dev prints when a new worker loaded the project: the reload line, then one line for each changed entry
 * that did not load (its first error line and fix, as the start lines say it) and one for each that loads again. A
 * save that broke an entry never reads as a plain "Reloaded … changed:" line.
 */
function devReloadedLines(
  event: Extract<StudioDevEvent, { kind: "studio.worker.reloaded" }>, project: Pick<StudioProject, "entries">,
  failingBefore: ReadonlySet<string>
): string[] {
  const broken: string[] = [];
  const back: string[] = [];
  for (const id of event.changedEntries) {
    const entry = project.entries.find((candidate) => candidate.id === id);
    if (entry === undefined) continue;
    if (entry.loadError !== undefined) broken.push(`  ${problemLine(entry.label, entry.loadError.message, entry.loadError.hint)}`);
    else if (failingBefore.has(id)) back.push(`  ${entry.label} loads again`);
  }
  if (broken.length === 0 || event.reason === "crash") return [devEventLine(event)!, ...broken, ...back];
  const failing = failingEntryIds(project);
  const loaded = event.changedEntries.filter((id) => !failing.has(id));
  const changed = loaded.length === 0 ? "" : `; changed: ${loaded.join(", ")}`;
  const count = broken.length === 1 ? "1 entry" : `${broken.length} entries`;
  return [`Reloaded (worker pid ${event.pid})${changed}, but ${count} did not load:`, ...broken, ...back];
}

/** The ids of the entries that did not load. */
function failingEntryIds(project: Pick<StudioProject, "entries">): Set<string> {
  return new Set(project.entries.filter((entry) => entry.loadError !== undefined).map((entry) => entry.id));
}

/** `text` ending as a sentence, so a next step can follow it. */
function sentence(text: string): string {
  const trimmed = text.trimEnd();
  return /[.!?]$/.test(trimmed) ? trimmed : `${trimmed}.`;
}

/**
 * True for a project path inside the store's sidecar root (`<database>.sidecars/` for a custom store, the store's own
 * folder for the default one). Studio resolves that root canonically, so compare against both the watched root as
 * given and its real path: a project reached through a symlink (macOS /tmp, /var) still matches.
 */
function insideStoreSidecars(watched: string, storePath: string): (relative: string) => boolean {
  const sidecars = path.dirname(studioTraceDirectory(storePath));
  let real = watched;
  try { real = realpathSync(watched); } catch { /* not created yet: compare as given */ }
  const given = insideDirectory(watched, sidecars);
  const resolved = real === watched ? given : insideDirectory(real, sidecars);
  return (file) => given(file) || resolved(file);
}

/** True for a project path (relative to `root`, `/`-separated) inside `directory`; never true when it lies outside the root. */
function insideDirectory(root: string, directory: string): (relative: string) => boolean {
  const relative = path.relative(path.resolve(root), path.resolve(directory)).split(path.sep).join("/");
  if (relative === "" || relative.startsWith("..") || path.isAbsolute(relative)) return () => false;
  return (file) => file === relative || file.startsWith(`${relative}/`);
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { stopHandling } from "../second-signal.js";
import { withoutReloadLoops } from "./reload-guard.js";
import { VISITOR_DOOR } from "./dev-tunnel.js";
import { oldRunFile } from "./dev-old-runs.js";
import { devSwarmHub } from "./swarm-hub-setting.js";
