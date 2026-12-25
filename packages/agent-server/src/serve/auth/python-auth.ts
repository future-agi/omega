// A Python project policy (`"auth": { "path": "./auth.py:auth" }`): handlers written with omega_client.auth run in a worker process,
// `<python> -m omega_client.auth_serve <module file> <export>`, started with the environment a graph child of the project gets, that
// speaks omega-auth/1, one JSON object per line, one request in flight at a time. Every failure is a refusal: a worker that cannot start
// is the startup error, and a call that errors, times out or meets a dead worker throws a fixed message (nothing it says reaches a client).
import { spawn, type ChildProcess } from "node:child_process";
import { realpath, stat } from "node:fs/promises";
import path from "node:path";
import { SERVE_IMPLICIT_ALLOW, SERVE_RUN_ANALYTICS_KEY, type ServeAuthDecision, type ServeAuthenticate, type ServeAuthHandler, type ServeAuthHandlers, type ServeUserPrincipal } from "./actions.js";
import { bridgeAuthDataDir, bridgeEnvPassthrough, projectChildEnvironment, startHandOffProcess, type BridgeChildOwner, type BridgeProcessSeams } from "@omega/studio-adapter-bridge";
import { studioHostEnvNameClass } from "@omega/studio-protocol"; import { keysWithoutTheirSettings, type KeyWithoutSettings } from "./provider-settings.js";
import { LayoutHRefusal, layoutHChildIdentity, layoutHRefusal } from "../layout-h.js";

export const PYTHON_AUTH_HANDSHAKE_MS = 10_000;
export const PYTHON_AUTH_CALL_MS = 5_000;
export const PYTHON_AUTH_CLOSE_MS = 2_000;
export const PYTHON_AUTH_MAX_LINE = 1024 * 1024;
export const PYTHON_AUTH_UNAVAILABLE = "Project authorization is unavailable.";
const ERROR = "Invalid project auth configuration";
/** What a hand-off worker's handshake failure says; the reason is the worker's own stderr. */
export const PYTHON_AUTH_START_FAILED = "Project authorization could not start.";
const RESOURCES = new Set(["server", "entries", "assistants", "threads", "runs", "receipts", "datasets", "evaluators", "experiments", "dev", "docs", "store", "metrics", "crons", "prompts", "projects", "annotationQueues", "prices"]);
const ACTIONS = new Set(["read", "search", "create", "update", "delete", "create_run", "cancel", "stream"]);
/** Resources with routes decided as write (see actions.ts), so a handler may also be keyed `<resource>:write` (`prices:write` is the one that allows custom price edits; a project's delete is `projects:delete`). */
const READ_WRITE_RESOURCES = new Set(["projects", "prices"]);
/** The one resource whose operations are asked as `read`, `write` and (deleting a queue) `delete` only; its keys take no other action. */
const READ_WRITE_ONLY_RESOURCE = "annotationQueues";

/**
 * `*`, `<resource>` or `<resource>:<action>`, the grammar of a handler map's keys, and the one operation-id key, `getRunAnalytics` (run
 * analytics' explicit opt-in, actions.ts). omega_client.auth registers no such key, so a Python or LangGraph policy narrows analytics by filter.
 */
export function authKeyValid(key: string): boolean {
  const [resource, action, extra] = key.split(":");
  if (key === "*" || key === SERVE_RUN_ANALYTICS_KEY) return true;
  if (!RESOURCES.has(resource!) || extra !== undefined) return false;
  if (resource === READ_WRITE_ONLY_RESOURCE) return action === undefined || action === "read" || action === "write" || action === "delete";
  return action === undefined || ACTIONS.has(action) || (action === "write" && READ_WRITE_RESOURCES.has(resource!));
}

type Reply = Record<string, unknown>;
interface Call { readonly message: Reply; readonly resolve: (reply: Reply) => void; readonly reject: (error: Error) => void; timer?: NodeJS.Timeout; settled: boolean }
/** Another omega-auth/1 worker command (langgraph-auth.ts runs a langgraph_sdk.Auth with one), with the project's declared values by name. */
export interface PythonAuthWorker { readonly command: string; readonly args: readonly string[]; readonly declared: Readonly<Record<string, string>> }
export interface PythonAuth { readonly authenticate: ServeAuthenticate; readonly auth: ServeAuthHandlers; close(): Promise<void> }

const record = (value: unknown): value is Reply => value !== null && typeof value === "object" && Object.getPrototypeOf(value) === Object.prototype;
/** The refusal of a worker start the hand-off cannot make (no identity, no setpriv, a refused check); the specific reason goes to stderr. */
export const LAYOUT_H_PYTHON_AUTH_REFUSAL = "Custom auth is not supported on shared hosting yet.";
/**
 * Names a project may not give the worker, declared or allowlisted, matched case-insensitively: the server's and host's own, the loader's
 * and the dynamic linker's, name resolution, TLS trust, proxies, the shell's, and model endpoints. refusedWorkerName refuses the union of
 * these local lists and studio-protocol studioHostEnvNameClass (the host-environment name set every Studio write path uses), so neither
 * side's names are dropped. A refused base name (PATH, HOME, TMPDIR) keeps the host's own value: only the project's write is refused.
 */
const REFUSED_WORKER_PREFIXES: readonly string[] = ["OMEGA_", "FI_", "LD_", "DYLD_", "PYTHON", "MALLOC_", "GIT_", "OPENSSL_", "AGENTCC_"];
const REFUSED_WORKER_NAMES: ReadonlySet<string> = new Set([
  "NODE_OPTIONS", "NODE_PATH", "GLIBC_TUNABLES", "NODE_REPL_EXTERNAL_MODULE", "NODE_COMPILE_CACHE",
  "HOSTALIASES", "LOCALDOMAIN", "RES_OPTIONS", "RESOLV_HOST_CONF", "NIS_PATH", "GCONV_PATH", "GETCONF_DIR", "LOCPATH", "NLSPATH", "TZDIR", "TMPDIR",
  "SSL_CERT_FILE", "SSL_CERT_DIR", "NODE_EXTRA_CA_CERTS", "NODE_TLS_REJECT_UNAUTHORIZED", "REQUESTS_CA_BUNDLE", "CURL_CA_BUNDLE",
  "HTTP_PROXY", "HTTPS_PROXY", "ALL_PROXY", "NO_PROXY", "GRPC_PROXY", "FTP_PROXY", "WS_PROXY", "WSS_PROXY", "SOCKS_PROXY", "SOCKS5_PROXY",
  "PATH", "BASH_ENV", "ENV", "SHELLOPTS", "BASHOPTS", "PS4", "IFS", "HOME"
]);
const REFUSED_WORKER_SUFFIXES: readonly string[] = ["_BASE_URL", "_API_BASE", "_API_HOST"];
/** The local lists alone, matched case-insensitively (exported for the side-difference test). */
export const refusedWorkerNameLocal = (name: string): boolean => {
  const upper = name.toUpperCase();
  // NODE_*: the Node launcher's own variables (the Python bridge's runtime rule refuses them for a graph child too).
  return REFUSED_WORKER_PREFIXES.some((prefix) => upper.startsWith(prefix)) || upper.startsWith("NODE_") || REFUSED_WORKER_NAMES.has(upper) ||
    REFUSED_WORKER_SUFFIXES.some((suffix) => upper.endsWith(suffix)) || (upper.startsWith("FI_") && (upper.endsWith("_URL") || upper.endsWith("_ENDPOINT")));
};
/** A name a project may not give the worker: refused by the local lists OR by studioHostEnvNameClass (case-insensitive either way). */
export const refusedWorkerName = (name: string): boolean => studioHostEnvNameClass(name) !== undefined || refusedWorkerNameLocal(name);

/** What a project declares for its auth worker: its own values by name, and the names whose value may come from the server (bridge.env). */
export interface PythonAuthDeclared { readonly values?: Readonly<Record<string, string>>; readonly serverNames?: readonly string[] }

/**
 * The environment of an auth worker: the one a graph child of the project gets (studio-adapter-bridge projectChildEnvironment), from the
 * server's environment `base`: the host's base names, each declared name with the server's value where the operator allows it
 * (OMEGA_BRIDGE_ENV_PASSTHROUGH; `passthrough` undefined, no limit), else the project's own value, minus every refused name.
 */
export function authWorkerEnvironmentWithCount(base: NodeJS.ProcessEnv, declared: PythonAuthDeclared, passthrough: ReadonlySet<string> | undefined): { readonly env: NodeJS.ProcessEnv; readonly dropped: number; readonly withoutAddress: readonly KeyWithoutSettings[] } {
  const values = declared.values ?? {};
  const built = projectChildEnvironment({ base, declared: [...Object.keys(values), ...(declared.serverNames ?? [])], project: values, server: base, passthrough, refused: refusedWorkerName });
  // A provider's address is refused above, so a key of the server's goes to the provider's own one; the server's log says it when another is set.
  const own = (from: NodeJS.ProcessEnv, name: string): string | undefined => Object.hasOwn(from, name) ? from[name] : undefined;
  const keys = Object.keys(built.env).filter((name) => own(base, name) !== undefined && passthrough?.has(name) !== false);
  const withoutAddress = keysWithoutTheirSettings(keys, (name) => own(built.env, name), (name) => own(base, name)).filter(({ address }) => address !== undefined);
  return { env: { ...built.env }, dropped: built.dropped, withoutAddress };
}
/**
 * authWorkerEnvironmentWithCount's environment under the operator allowlist of `base` (OMEGA_BRIDGE_ENV_PASSTHROUGH); `layoutH` is the
 * caller's Layout H decision, required, so an unset list is empty with per-deployment child identities and no limit only without them.
 */
export function authWorkerEnvironment(base: NodeJS.ProcessEnv, declared: Readonly<Record<string, string>>, layoutH: boolean): NodeJS.ProcessEnv {
  return authWorkerEnvironmentWithCount(base, { values: declared }, bridgeEnvPassthrough(base, layoutH)).env;
}
const unavailable = () => new Error(PYTHON_AUTH_UNAVAILABLE);

/**
 * `OMEGA_AUTH_PYTHON` when set; else the project's `.venv/bin/python` when the real `.venv/bin` is inside the root and
 * `python` resolves to a regular file wherever it points (a venv links to its base interpreter), spawned by its `.venv`
 * path so Python finds the venv; else `python3`.
 */
async function interpreter(root: string): Promise<string> {
  if (process.env.OMEGA_AUTH_PYTHON !== undefined) return process.env.OMEGA_AUTH_PYTHON;
  const bin = path.join(root, ".venv", "bin");
  try {
    const relative = path.relative(root, await realpath(bin));
    if (relative !== "" && relative !== ".." && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative) &&
      (await stat(path.join(bin, "python"))).isFile()) return path.join(bin, "python");
  } catch { /* No usable venv interpreter. */ }
  return "python3";
}

/** The Layout H hand-off of a worker: the identity it runs as, where its own data directory lives, and the host's configuration. All inputs. */
export interface PythonAuthHandOff {
  readonly owner: BridgeChildOwner;
  /** The bridge data root (`<project>/.omega/bridge` or `/data/bridge`): the worker's own directory is `auth-python` inside it. */
  readonly dataRoot: string;
  /** The host configuration (bridgeHostConfiguration plus OMEGA_AUTH_PYTHON): read here and not given to the worker. */
  readonly hostConfiguration?: Readonly<Record<string, string | undefined>>;
  /** The environment the worker's own is built from (default: this process's). */
  readonly environment?: NodeJS.ProcessEnv;
  /** How many times a dead worker is started again; past it, auth denies for the rest of the server's life (default 3). */
  readonly maxRestarts?: number;
  /** Test seams of the shared hand-off (the spawn, /proc reads, directory preparation, setpriv access check, log). */
  readonly seams?: BridgeProcessSeams;
}
export const PYTHON_AUTH_MAX_RESTARTS = 3;

interface Launched { readonly child: ChildProcess; readonly kill: (signal: NodeJS.Signals) => void; readonly early?: readonly Buffer[] }
interface Worker {
  readonly keys: readonly string[];
  readonly authenticate: ServeAuthenticate;
  readonly auth: ServeAuthHandlers;
  dead(): boolean;
  close(): Promise<void>;
}

/** The interpreter of a hand-off worker: the host-configured absolute path, else the project's venv. Nothing is probed, run or stat-ed as the host. */
function handOffInterpreter(root: string, handOff: PythonAuthHandOff, note: (line: string) => void): string {
  const configured = handOff.hostConfiguration !== undefined && Object.hasOwn(handOff.hostConfiguration, "OMEGA_AUTH_PYTHON") ? handOff.hostConfiguration.OMEGA_AUTH_PYTHON : undefined;
  if (configured !== undefined && configured !== "") {
    if (!path.isAbsolute(configured)) { note("omega-bridge: python auth start refused: OMEGA_AUTH_PYTHON must be an absolute path"); throw new Error(LAYOUT_H_PYTHON_AUTH_REFUSAL); }
    note("omega-bridge: python auth interpreter: host-configured");
    return configured;
  }
  note("omega-bridge: python auth interpreter: project-venv");
  return path.join(root, ".venv", "bin", "python");
}

/** The worker's environment under the hand-off: the one it is built with, and its own HOME and TMPDIR. */
function handOffEnvironment(built: NodeJS.ProcessEnv, dataDir: string): NodeJS.ProcessEnv {
  const env = { ...built };
  env.HOME = dataDir;
  env.TMPDIR = dataDir;
  return env;
}

/** Starts the worker for `file` (absolute) and export `name` in `root`, and waits for its handshake. */
export async function startPythonAuth(root: string, file: string, name: string,
  options: { readonly handshakeMs?: number; readonly callMs?: number; readonly closeMs?: number; readonly worker?: PythonAuthWorker; readonly layoutH?: boolean; readonly handOff?: PythonAuthHandOff;
    /** The server's environment (AgentServerOptions.env); default this process's. The hand-off's own `environment` wins under Layout H. */
    readonly environment?: NodeJS.ProcessEnv;
    /** The manifest route's declared values (manifest `env`) and bridge.env names; a langgraph worker brings its own `declared`. */
    readonly declared?: Readonly<Record<string, string>>; readonly serverNames?: readonly string[] } = {}): Promise<PythonAuth> {
  const layoutH = options.layoutH ?? layoutHChildIdentity();
  // One environment for the first start and every restart, built once: the server's, then what the project declares.
  const base = (layoutH ? options.handOff?.environment : undefined) ?? options.environment ?? process.env;
  const built = authWorkerEnvironmentWithCount(base, { values: options.worker?.declared ?? options.declared ?? {}, serverNames: options.serverNames ?? [] }, bridgeEnvPassthrough(base, layoutH));
  process.stderr.write(`omega serve: the auth worker's environment left out ${built.dropped} declared environment name${built.dropped === 1 ? "" : "s"} (refused, or not on OMEGA_BRIDGE_ENV_PASSTHROUGH)\n`);
  for (const { key, address } of built.withoutAddress)
    process.stderr.write(`omega serve: in the auth worker ${key} goes to ${address!.home}: ${address!.name} is set here, and an auth worker is never given an address\n`);
  const timing = { ...(options.handshakeMs === undefined ? {} : { handshakeMs: options.handshakeMs }), ...(options.callMs === undefined ? {} : { callMs: options.callMs }),
    ...(options.closeMs === undefined ? {} : { closeMs: options.closeMs }) };
  if (!layoutH) {
    const direct = async (): Promise<Launched> => {
      const child = options.worker === undefined
        ? spawn(await interpreter(root), ["-m", "omega_client.auth_serve", file, name], { cwd: root, env: { ...built.env }, stdio: ["pipe", "pipe", "inherit"] })
        : spawn(options.worker.command, [...options.worker.args], { cwd: root, env: { ...built.env }, stdio: ["pipe", "pipe", "inherit"], shell: false });
      return { child, kill: signal => { child.kill(signal); } };
    };
    const worker = await launchWorker(direct, timing);
    return { authenticate: worker.authenticate, auth: worker.auth, close: () => worker.close() };
  }
  // Layout H: the worker starts through the hand-off a bridge child takes (setpriv as the child, the host self-check, the status check), with the
  // identity and configuration it is given. Without them, or when any check refuses, the start is the fixed refusal and the server does not start.
  const handOff = options.handOff;
  if (handOff === undefined) { process.stderr.write("omega-bridge: python auth start refused: no child identity was given\n"); throw layoutHRefusal("python auth worker", LAYOUT_H_PYTHON_AUTH_REFUSAL); }
  const seams = handOff.seams ?? {};
  const note = (line: string): void => { try { (seams.log ?? ((text: string): void => { process.stderr.write(`${text}\n`); }))(line); } catch { /* A logging failure changes nothing. */ } };
  let program: string;
  try { program = handOffInterpreter(root, handOff, note); } catch { throw layoutHRefusal("python auth worker", LAYOUT_H_PYTHON_AUTH_REFUSAL); }
  const dataDir = bridgeAuthDataDir(handOff.dataRoot);
  const argv = [program, ...(options.worker === undefined ? ["-m", "omega_client.auth_serve", file, name] : options.worker.args)];
  const env = handOffEnvironment(built.env, dataDir);
  const launch = async (): Promise<Launched> => {
    try {
      const started = await startHandOffProcess(handOff.owner, argv, { cwd: root, env: { ...env }, dataDir }, seams);
      return { child: started.child, kill: signal => { started.killGroup(signal); }, early: started.early };
    } catch { throw layoutHRefusal("python auth worker", LAYOUT_H_PYTHON_AUTH_REFUSAL); }
  };
  // A handshake that fails after the hand-off is a fixed auth-start error (the worker's own stderr has the reason), not a configuration error.
  let current = await launchWorker(launch, timing).catch((error: unknown) => {
    throw error instanceof LayoutHRefusal ? error : layoutHRefusal("python auth worker", PYTHON_AUTH_START_FAILED);
  });
  const maxRestarts = handOff.maxRestarts ?? PYTHON_AUTH_MAX_RESTARTS;
  let restarts = 0, exhausted = false, closed = false, restarting: Promise<void> | undefined;
  // A request in flight when the worker exits is denied. The next request waits for a bounded restart; past the bound, every request is denied
  // for the rest of the server's life.
  const live = async (): Promise<Worker> => {
    if (!current.dead()) return current;
    if (closed || exhausted) throw unavailable();
    restarting ??= (async () => {
      try {
        if (restarts >= maxRestarts) { exhausted = true; throw unavailable(); }
        restarts += 1;
        const next = await launchWorker(launch, timing);
        if (closed || next.keys.length !== current.keys.length || next.keys.some((key, index) => key !== current.keys[index])) { exhausted = true; await next.close(); throw unavailable(); }
        current = next;
      } catch { exhausted = exhausted || restarts >= maxRestarts; throw unavailable(); }
      finally { restarting = undefined; }
    })();
    await restarting;
    return current;
  };
  const authenticate: ServeAuthenticate = async request => { const worker = await live(); return await worker.authenticate(request); };
  const handlers = Object.freeze(Object.fromEntries(current.keys.map(key =>
    [key, (async request => { const worker = await live(); return await (worker.auth as Readonly<Record<string, ServeAuthHandler>>)[key]!(request); }) satisfies ServeAuthHandler])));
  return { authenticate, auth: handlers, close: async () => { closed = true; await restarting?.catch(() => undefined); await current.close(); } };
}

/** Launches one worker process and speaks omega-auth/1 with it: the handshake, one request in flight, every failure a refusal. */
async function launchWorker(launch: () => Promise<Launched>, options: { readonly handshakeMs?: number; readonly callMs?: number; readonly closeMs?: number }): Promise<Worker> {
  const { child, kill, early } = await launch();
  const stdin = child.stdin!, stdout = child.stdout!;
  if (child.stderr !== null) {
    for (const chunk of early ?? []) process.stderr.write(chunk);
    child.stderr.on("data", (chunk: Buffer) => { process.stderr.write(chunk); });
  }
  const exited = new Promise<void>(resolve => { child.once("exit", () => resolve()); child.once("error", () => resolve()); });
  const queue: Call[] = [];
  let inflight: { readonly id: number; readonly call: Call } | undefined;
  let nextId = 0, dead = false, buffered = Buffer.alloc(0);
  let first: ((line: string | undefined) => void) | undefined;
  const hello = new Promise<string | undefined>(resolve => { first = resolve; });

  const settle = (call: Call, reply: Reply | undefined) => {
    if (call.settled) return;
    call.settled = true;
    clearTimeout(call.timer);
    // A reply that owns `error` is a refusal whatever else it carries.
    if (reply === undefined || Object.hasOwn(reply, "error")) call.reject(unavailable()); else call.resolve(reply);
  };
  const refuse = () => {
    dead = true;
    first?.(undefined);
    first = undefined;
    for (const call of [...(inflight === undefined ? [] : [inflight.call]), ...queue.splice(0)]) settle(call, undefined);
    inflight = undefined;
  };
  const poison = () => { refuse(); kill("SIGKILL"); };
  const pump = () => {
    while (!dead && inflight === undefined && queue.length > 0) {
      const call = queue.shift()!;
      if (call.settled) continue;
      let line: string;
      try { line = `${JSON.stringify({ id: nextId + 1, ...call.message })}\n`; } catch { settle(call, undefined); continue; }
      inflight = { id: ++nextId, call };
      stdin.write(line);
    }
  };
  const onLine = (line: string) => {
    if (first !== undefined) { const handshake = first; first = undefined; handshake(line); return; }
    let reply: unknown;
    try { reply = JSON.parse(line); } catch { poison(); return; }
    // Only the in-flight id may answer; a timed-out call keeps its slot until its late answer, which is discarded.
    if (inflight === undefined || !record(reply) || reply.id !== inflight.id) { poison(); return; }
    const { call } = inflight;
    inflight = undefined;
    settle(call, reply);
    pump();
  };
  child.on("exit", refuse);
  child.on("error", refuse);
  stdin.on("error", poison);
  stdout.on("error", poison);
  stdout.on("data", (chunk: Buffer) => {
    if (dead) return;
    buffered = Buffer.concat([buffered, chunk]);
    for (let end = buffered.indexOf(10); end !== -1 && !dead; end = buffered.indexOf(10)) {
      if (end > PYTHON_AUTH_MAX_LINE) { poison(); return; }
      const line = buffered.subarray(0, end).toString("utf8");
      buffered = buffered.subarray(end + 1);
      onLine(line);
    }
    if (buffered.length > PYTHON_AUTH_MAX_LINE) poison();
  });

  const timer = setTimeout(() => first?.(undefined), options.handshakeMs ?? PYTHON_AUTH_HANDSHAKE_MS);
  const line = await hello;
  clearTimeout(timer);
  let keys: string[];
  try {
    const handshake: unknown = line === undefined ? undefined : JSON.parse(line);
    const handlers: unknown = record(handshake) ? handshake.handlers : undefined;
    if (dead || !record(handshake) || handshake.protocol !== "omega-auth/1" || handshake.ready !== true || !Array.isArray(handlers) ||
      !handlers.every((key: unknown) => typeof key === "string" && authKeyValid(key)) || new Set(handlers).size !== handlers.length) throw new Error(ERROR);
    keys = handlers as string[];
  } catch {
    poison();
    await exited;
    throw new Error(ERROR);
  }

  const callMs = options.callMs ?? PYTHON_AUTH_CALL_MS;
  const call = (message: Reply) => new Promise<Reply>((resolve, reject) => {
    if (dead) { reject(unavailable()); return; }
    const entry: Call = { message, resolve, reject, settled: false };
    // A queued call that times out leaves the queue unsent; an in-flight one keeps its slot (onLine).
    entry.timer = setTimeout(() => { if (queue.includes(entry)) queue.splice(queue.indexOf(entry), 1); settle(entry, undefined); }, callMs);
    queue.push(entry);
    pump();
  });
  const authenticate: ServeAuthenticate = async ({ method, pathname, headers }) => {
    const reply = await call({ op: "authenticate", request: { method, pathname, headers } });
    const user = Object.hasOwn(reply, "user") ? reply.user : undefined;
    if (user === null) return null;
    if (!record(user)) throw unavailable();
    // The front validates the identity as it does a JS hook's; the kind is the server's, never the worker's.
    return { kind: "user", id: user.id, ...(Object.hasOwn(user, "attributes") ? { attributes: user.attributes } : {}) } as ServeUserPrincipal;
  };
  const decide = (reply: Reply): ServeAuthDecision => {
    const decision = Object.hasOwn(reply, "decision") ? reply.decision : undefined;
    if (!record(decision)) throw unavailable();
    const allow = Object.hasOwn(decision, "allow") ? decision.allow : undefined;
    const status = Object.hasOwn(decision, "status") ? decision.status : undefined;
    const reason = Object.hasOwn(decision, "reason") ? decision.reason : undefined;
    // Only a literal true allows (the front reads `allow` by truthiness); a refusal is 403 or 404 with a reason. An allow no handler gave stays the implicit allow (no creator grant, crons.ts).
    if (allow === true) {
      return decision.implicit === true && !Object.hasOwn(decision, "metadata") && !Object.hasOwn(decision, "filter") ? SERVE_IMPLICIT_ALLOW : { allow: true, ...(Object.hasOwn(decision, "metadata") ? { metadata: decision.metadata } : {}),
        ...(Object.hasOwn(decision, "filter") ? { filter: decision.filter } : {}) } as ServeAuthDecision;
    }
    if (allow === false && (status === 403 || status === 404) && typeof reason === "string") return { allow: false, status, reason };
    throw unavailable();
  };
  const auth = Object.freeze(Object.fromEntries(keys.map(key =>
    [key, (async request => decide(await call({ op: "authorize", key, request }))) satisfies ServeAuthHandler])));
  let closing: Promise<void> | undefined;
  const close = () => closing ??= (async () => {
    refuse();
    stdin.end();
    const killTimer = setTimeout(() => kill("SIGKILL"), options.closeMs ?? PYTHON_AUTH_CLOSE_MS);
    await exited;
    clearTimeout(killTimer);
    // The worker's descendants go with its group.
    kill("SIGKILL");
  })();
  return { keys, authenticate, auth, dead: () => dead, close };
}
