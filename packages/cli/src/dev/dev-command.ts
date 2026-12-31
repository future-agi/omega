// `omega dev`: the flag table (seam: one row per flag), argument parsing and the command itself. Starting
// the server is dev-start.ts; what it prints is dev-print.ts.

import { existsSync, statSync } from "node:fs";
import path from "node:path";
import { omegaDocsUrl } from "../docs-urls.js";
import {
  DEFAULT_RELOAD_GRACE_MS, DEFAULT_STUDIO_CONTENT_LANE, DEFAULT_STUDIO_STORE_PATH, LEGACY_STUDIO_RUNS_PATH, normalizeStudioOrigin,
  parseStudioContentLane, STUDIO_MIN_REDACTED_LENGTH, STUDIO_OPTIONAL_ROUTE_GROUPS, STUDIO_RELOAD_MODES, type StudioContentLane,
  type StudioReloadMode, type StudioRouteGroup
} from "@omega/studio";
import { resolveStudioEmbedTrust } from "./dev-embed.js";
import { DEFAULT_STUDIO_PORT, exactPortProblem } from "./dev-port.js";
import { runStudioDevInTerminal } from "./dev-terminal.js";
import { printStudioDevStart } from "./dev-print.js";
import { startStudioDev, StudioTypeScriptNodeVersionRefusal } from "./dev-start.js";
import { startDevTunnel, visitorPortOf } from "./dev-tunnel.js";

export { loadStudioWorkflow, startStudioDev, type LoadedStudioWorkflow, type StudioDevHandle } from "./dev-start.js";

const DEFAULT_HOST = "127.0.0.1";

export interface OperatorObservationArgs {
  readonly socketPath: string;
  readonly operatorPid: number;
  readonly attemptId: string;
  readonly observerSha256: string;
}
class ObservationOptionsError extends Error {
  readonly code = "OBS_OPTIONS_REFUSED";
  constructor() { super("OBS_OPTIONS_REFUSED"); this.stack = "OBS_OPTIONS_REFUSED"; Object.freeze(this); }
}
const OBSERVATION_FLAGS = ["--observe-operator-socket", "--observe-operator-pid", "--observe-attempt-id", "--observe-observer-sha256"] as const;
function hasObservationFlags(args: readonly string[]): boolean {
  return args.some((arg) => OBSERVATION_FLAGS.includes(arg.split("=", 1)[0] as typeof OBSERVATION_FLAGS[number]));
}
/** Shared grammar only: no observation runtime import, process sampling or I/O. */
export function validateOperatorObservation(value: unknown, host: unknown, tokenFile?: unknown): OperatorObservationArgs {
  const fail = (): never => { throw new ObservationOptionsError(); };
  if (host !== DEFAULT_HOST || tokenFile !== undefined || value === null || typeof value !== "object" || Array.isArray(value)) return fail();
  if (Object.getPrototypeOf(value) !== Object.prototype && Object.getPrototypeOf(value) !== null) return fail();
  const keys = ["socketPath", "operatorPid", "attemptId", "observerSha256"];
  const own = Reflect.ownKeys(value);
  if (own.length !== keys.length || !own.every((key) => typeof key === "string" && keys.includes(key))) return fail();
  for (const key of keys) { const descriptor = Object.getOwnPropertyDescriptor(value, key); if (descriptor === undefined || !("value" in descriptor)) return fail(); }
  const v = value as Record<string, unknown>;
  if (typeof v.socketPath !== "string" || !/^\/(?:[A-Za-z0-9._-]+\/)*[A-Za-z0-9._-]+$/.test(v.socketPath) ||
    v.socketPath.split("/").some((part) => part === "." || part === "..") || Buffer.byteLength(v.socketPath) > 100 ||
    Buffer.byteLength(v.socketPath.slice(v.socketPath.lastIndexOf("/") + 1)) > 64) return fail();
  if (typeof v.operatorPid !== "number" || !Number.isInteger(v.operatorPid) || v.operatorPid < 1 || v.operatorPid > 2147483647) return fail();
  if (typeof v.attemptId !== "string" || !/^[0-9a-f]{64}$/.test(v.attemptId) || typeof v.observerSha256 !== "string" || !/^[0-9a-f]{64}$/.test(v.observerSha256)) return fail();
  return Object.freeze({ socketPath: v.socketPath, operatorPid: v.operatorPid, attemptId: v.attemptId, observerSha256: v.observerSha256 });
}
function observeFlag(draft: DevArgsDraft, key: keyof OperatorObservationArgs, value: string): void {
  const values = draft.observation ??= {};
  if (Object.hasOwn(values, key) || value === "" || value.trim() !== value) throw new ObservationOptionsError();
  values[key] = value;
}
function observationTuple(draft: DevArgsDraft): OperatorObservationArgs | undefined {
  const values = draft.observation;
  if (values === undefined) return undefined;
  if (typeof values.operatorPid !== "string" || !/^[1-9][0-9]*$/.test(values.operatorPid) || Object.keys(values).length !== 4) throw new ObservationOptionsError();
  return validateOperatorObservation({ socketPath: values.socketPath, operatorPid: Number(values.operatorPid), attemptId: values.attemptId, observerSha256: values.observerSha256 }, draft.host, draft.tokenFile);
}

export interface StudioDevArgs {
  /** Explicit four-flag tuple. Absence means no observation runtime work. */
  readonly operatorObservation?: OperatorObservationArgs;
  /** The project: a directory with omega.studio.json (or omega.workflow.json / omega.agent.json), or the manifest. */
  readonly projectPath: string;
  /** One workflow module instead of a project. */
  readonly workflowPath?: string;
  readonly host: string;
  /** The port; undefined: Studio's own, 4191, else the next free one a browser opens (dev-port.ts). */
  readonly port?: number;
  /** In a terminal, open Studio in the browser once it listens (`--no-open` turns it off). */
  readonly open: boolean;
  /** `--new-key`: replace the project's key (older links stop working). */
  readonly newKey: boolean;
  /** Explicit public HTTPS forwarding; omitted by older callers means off. */
  readonly tunnel?: boolean;
  /** The SQLite dev store. */
  readonly storePath: string;
  /** A JSON run file from an older omega dev, listed read-only. */
  readonly legacyStorePath: string;
  readonly disabledRouteGroups: readonly StudioRouteGroup[];
  /** Browser origins besides Studio's own that may call it (normalized). */
  readonly allowOrigins: readonly string[];
  /** Origins that may frame the page and hand it the key (--embed-origin, then the Future AGI app; normalized). */
  readonly embedOrigins?: readonly string[];
  /** The Future AGI app the printed "Open in Future AGI" link opens, when one is configured. */
  readonly platformOrigin?: string;
  /** Where to also write this start's token (opt-in); removed when omega dev stops. */
  readonly tokenFile?: string;
  /** What a project file change does: restart the worker (after a grace period), defer until runs finish, or nothing. */
  readonly reload: StudioReloadMode;
  /** --inspect: the worker's Node inspector port on 127.0.0.1 (0: any free one). */
  readonly inspectPort?: number;
  /** --debug-port / --wait-for-client: the Python LangGraph bridge child's debugpy listener on 127.0.0.1. */
  readonly pythonDebug?: { readonly port: number; readonly wait: boolean };
  /** --max-concurrent-runs: runs beyond it wait `queued` (default: no limit). */
  readonly maxConcurrentRuns?: number;
  /** --queued-runs-on-restart: what a restart does with queued and delayed runs whose server is gone (default: resume them). */
  readonly queuedRunsOnRestart?: "resume" | "cancel";
  /**
   * --content-lane: keep what calls say (prompts, model text, tool arguments and results) in call events on this machine (`local`), or
   * drop it from them (`off`). Run state stays either way: step outputs, the arguments of a tool call waiting for a person, receipts.
   */
  readonly contentLane: StudioContentLane;
}

interface DevArgsDraft {
  project?: string; workflow?: string; host: string; port?: number; store?: string; legacyStore?: string; disabled: StudioRouteGroup[];
  origins: string[]; embedders: string[]; tokenFile?: string; reload: StudioReloadMode; inspect?: number; debugPort?: number; waitForClient?: boolean; open: boolean; newKey: boolean;
  maxConcurrentRuns?: number; queuedRunsOnRestart?: "resume" | "cancel"; contentLane?: StudioContentLane; reclaimExportLock?: string;
  observation?: Partial<Record<keyof OperatorObservationArgs, string>>;
  tunnel?: boolean;
}

interface DevFlag {
  readonly names: readonly string[];
  readonly value?: string;
  /** The value when the flag is given bare (`--inspect`); without one, a bare flag needs the next argument. */
  readonly bare?: string;
  readonly help: string;
  apply(draft: DevArgsDraft, value: string): void;
}

/** Every `omega dev` flag (seam): one row each. */
export const DEV_FLAGS: readonly DevFlag[] = [
  { names: ["--tunnel"], bare: "", help: "expose Studio through a public HTTPS quick tunnel (requires cloudflared and the Studio key; leaves --host unchanged)", apply: (d) => { d.tunnel = true; } },
  { names: ["--observe-operator-socket"], value: "<absolute-path>", help: "opt in to the Linux operator stream (requires all four observation flags and non-TTY stdout; no terminal UI)", apply: (d, v) => observeFlag(d, "socketPath", v) },
  { names: ["--observe-operator-pid"], value: "<pid>", help: "select the independently sampled operator process", apply: (d, v) => observeFlag(d, "operatorPid", v) },
  { names: ["--observe-attempt-id"], value: "<64-lowercase-hex>", help: "fixed transport-only attempt identifier", apply: (d, v) => observeFlag(d, "attemptId", v) },
  { names: ["--observe-observer-sha256"], value: "<64-lowercase-hex>", help: "expected frozen operator entrypoint label", apply: (d, v) => observeFlag(d, "observerSha256", v) },
  { names: ["--project", "-p"], value: "<dir|omega.studio.json>", help: "the project to serve (default: this directory)", apply: (d, v) => { d.project = v; } },
  { names: ["--workflow", "-w"], value: "<module>", help: "serve one workflow module instead of a project", apply: (d, v) => { d.workflow = v; } },
  { names: ["--port"], value: "<n>", help: `port to listen on (default: the first free one from ${DEFAULT_STUDIO_PORT} a browser opens; 0: any free port)`,
    apply: (d, v) => { const port = parsePort(v); const problem = exactPortProblem(port); if (problem !== undefined) throw new Error(problem); d.port = port; } },
  { names: ["--no-open"], bare: "", help: "do not open Studio in your browser (in a terminal it opens by itself)", apply: (d) => { d.open = false; } },
  { names: ["--new-key"], bare: "", help: "replace this project's key in .omega/studio.key; links with the old key cannot open the new server",
    apply: (d) => { d.newKey = true; } },
  { names: ["--host"], value: "<loopback>", help: "loopback address to bind (default 127.0.0.1); others are refused", apply: (d, v) => { d.host = v; } },
  { names: ["--store"], value: "<path>", help: `the SQLite dev store (default ${DEFAULT_STUDIO_STORE_PATH})`,
    apply: (d, v) => { d.store = parseStorePath(v); } },
  { names: ["--legacy-store"], value: "<path>", help: `an older JSON run file to list read-only (default ${LEGACY_STUDIO_RUNS_PATH})`,
    apply: (d, v) => { d.legacyStore = v; } },
  { names: ["--disable-routes"], value: "<groups>", help: `route groups to leave off: ${STUDIO_OPTIONAL_ROUTE_GROUPS.join(", ")} (comma-separated)`,
    apply: (d, v) => { d.disabled = parseRouteGroups(v); } },
  { names: ["--allow-origin"], value: "<origin>", help: "a browser origin that may call Studio with the token (repeatable)",
    apply: (d, v) => { d.origins.push(parseOrigin(v)); } },
  { names: ["--embed-origin"], value: "<origin>", help: "a page origin that may frame Studio and hand it the key, e.g. Future AGI (repeatable)",
    apply: (d, v) => { d.embedders.push(parseOrigin(v, "--embed-origin")); } },
  { names: ["--token-file"], value: "<path>", help: "also write a copy of the project's key to an owner-only file (not a symlink); removed on exit only if still this start's export; proven-dead publisher locks are reclaimed only with qualified machine identity and the same stable boot; Linux also requires the same PID namespace and an absent PID (ESRCH), never mismatched start identity; live-looking or reused Linux PIDs require explicit recovery; Darwin permits an absent PID or mismatched process start identity; live or unidentified locks refuse; an anonymous earlier-version <token-file>.lock needs manual recovery: confirm no omega dev publisher is running on any machine or PID namespace sharing this store, then remove the anonymous sidecar, or use another --token-file path; without a stable boot id or qualified machine identity automatic recovery refuses; generation-bearing refusals give the exact --reclaim-export-lock command; use a separate path from .omega/studio.key",
    apply: (d, v) => { d.tokenFile = v; } },
  { names: ["--reload"], value: "<restart|defer|off>",
    help: `on a project file change: restart the worker (in-flight runs get ${DEFAULT_RELOAD_GRACE_MS / 1000} s), defer until they finish, or off`,
    apply: (d, v) => { d.reload = parseReload(v); } },
  { names: ["--inspect"], value: "[=<port>]", bare: "9229", help: "start the worker with the Node inspector on 127.0.0.1 (default 9229; 0 picks a free port)",
    apply: (d, v) => { d.inspect = parseInspectPort(v); } },
  { names: ["--debug-port"], value: "<n>", help: "attach debugpy to the Python LangGraph bridge child, listening on 127.0.0.1 only (port 1-65535; needs debugpy in the project's Python environment)",
    apply: (d, v) => { d.debugPort = parseDebugPort(v); } },
  { names: ["--wait-for-client"], bare: "", help: "with --debug-port: the Python child does not start serving until a debugger attaches",
    apply: (d) => { d.waitForClient = true; } },
  { names: ["--max-concurrent-runs"], value: "<n>", help: "run at most n runs at once; more wait as Queued (default: no limit)",
    apply: (d, v) => { d.maxConcurrentRuns = parsePositive(v, "--max-concurrent-runs"); } },
  { names: ["--queued-runs-on-restart"], value: "<resume|cancel>",
    help: "after a restart, start the queued and delayed runs the stopped server left (resume, default) or cancel them (cancel)",
    apply: (d, v) => { d.queuedRunsOnRestart = parseQueuedRunsOnRestart(v); } },
  { names: ["--content-lane"], value: "<local|off>",
    help: "keep what calls say (prompts, model text, tool arguments) for Calls on this machine (local, default) or drop it (off)",
    apply: (d, v) => { d.contentLane = parseStudioContentLane(v); } }, studioExportReclaimFlag()
];

export function parseStudioDevArgs(
  args: readonly string[], cwd = currentDirectory(), env: Readonly<Record<string, string | undefined>> = process.env
): StudioDevArgs {
  if (!hasObservationFlags(args)) return parseDevArgs(args, cwd, env);
  try { return parseDevArgs(args, cwd, env); }
  catch { throw new ObservationOptionsError(); }
}
function parseDevArgs(args: readonly string[], cwd: string, env: Readonly<Record<string, string | undefined>>): StudioDevArgs {
  const draft: DevArgsDraft = { host: DEFAULT_HOST, disabled: [], origins: [], embedders: [], reload: "restart", open: true, newKey: false };
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index] ?? "";
    const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.slice(0, equals) : arg;
    if (name === "--help" || name === "-h") throw new Error(studioDevHelp());
    const flag = DEV_FLAGS.find((item) => item.names.includes(name));
    if (flag === undefined) throw new Error(`Unknown omega dev option ${JSON.stringify(arg)}.${name === "--dir" || !arg.startsWith("-") ? " To name the project folder: omega dev --project <folder>." : ""} ${studioDevUsage()}`);
    if (flag.bare === "" && equals > 0) throw new Error(`${name} takes no value. ${studioDevUsage()}`);
    flag.apply(draft, equals > 0 ? arg.slice(equals + 1) : flag.bare ?? requiredValue(args, ++index, name));
  }
  if (draft.reclaimExportLock !== undefined) throw new Error("--reclaim-export-lock is a command-only maintenance action, not a Studio startup option.");
  if (draft.waitForClient === true && draft.debugPort === undefined) throw new Error("--wait-for-client needs --debug-port <n>.");
  const operatorObservation = observationTuple(draft);
  if (draft.project !== undefined && draft.workflow !== undefined) throw new Error("Use --project or --workflow, not both.");
  let workflowPath: string | undefined;
  if (draft.workflow !== undefined) {
    if (draft.workflow.trim() === "") throw new Error("--workflow requires a module path");
    workflowPath = path.resolve(cwd, draft.workflow);
    if (!existsSync(workflowPath)) throw new Error(`Workflow module was not found: ${draft.workflow}`);
  }
  const projectPath = path.resolve(cwd, draft.project ?? ".");
  if (!existsSync(projectPath)) throw new Error(`Project was not found: ${draft.project ?? "the current directory"}`);
  const root = workflowPath !== undefined ? cwd : statSync(projectPath).isFile() ? path.dirname(projectPath) : projectPath;
  const embed = resolveStudioEmbedTrust([...new Set(draft.embedders)], env);
  return {
    ...(operatorObservation === undefined ? {} : { operatorObservation }),
    projectPath,
    ...(workflowPath === undefined ? {} : { workflowPath }),
    host: draft.host.trim() || DEFAULT_HOST,
    // The draft's own port only (set by --port): a port only Object.prototype holds never becomes the listening port.
    ...(Object.hasOwn(draft, "port") && draft.port !== undefined ? { port: draft.port } : {}),
    open: draft.open,
    newKey: draft.newKey,
    tunnel: Object.hasOwn(draft, "tunnel") && draft.tunnel === true,
    storePath: draft.store === undefined ? path.resolve(root, DEFAULT_STUDIO_STORE_PATH) : path.resolve(cwd, draft.store),
    legacyStorePath: draft.legacyStore === undefined ? path.resolve(root, LEGACY_STUDIO_RUNS_PATH) : path.resolve(cwd, draft.legacyStore),
    disabledRouteGroups: draft.disabled,
    allowOrigins: [...new Set(draft.origins)],
    embedOrigins: embed.embedOrigins,
    ...(embed.platformOrigin === undefined ? {} : { platformOrigin: embed.platformOrigin }),
    ...(draft.tokenFile === undefined ? {} : { tokenFile: path.resolve(cwd, draft.tokenFile) }),
    reload: draft.reload,
    ...(draft.inspect === undefined ? {} : { inspectPort: draft.inspect }),
    ...(draft.debugPort === undefined ? {} : { pythonDebug: { port: draft.debugPort, wait: draft.waitForClient === true } }),
    ...(draft.maxConcurrentRuns === undefined ? {} : { maxConcurrentRuns: draft.maxConcurrentRuns }),
    ...(draft.queuedRunsOnRestart === undefined ? {} : { queuedRunsOnRestart: draft.queuedRunsOnRestart }),
    contentLane: draft.contentLane ?? DEFAULT_STUDIO_CONTENT_LANE
  };
}

export function studioDevHelp(): string {
  const rows = DEV_FLAGS.map((flag) => `  ${`${flag.names.join(", ")} ${flag.value ?? ""}`.padEnd(39)}  ${flag.help}`);
  return [
    studioDevUsage(),
    "",
    "Start Omega Studio on this machine for a project: every entry its omega.studio.json lists (or the",
    "omega.workflow.json and omega.agent.json of an `omega init` project), each with its declared graph,",
    "schemas and load status. An entry that fails to load shows its error while the others still serve.",
    "Each entry names a module and an export: a defineWorkflow() result, a defineTeam() graph or an agent.",
    "Workflow and team modules that export `app` (createOmega) run through app.runWorkflow and Continue",
    "through app.resumeWorkflow, with their own tools. --workflow <module> serves one module as before.",
    "Entry modules load and run in a worker process, never in omega dev itself: TypeScript through the",
    "project's tsx when it depends on it, else Node's own type stripping (Node 22.18 or later). Saving a file",
    "in the project restarts only the worker (--reload); threads, runs and the link stay, runs it was",
    "executing show as interrupted, and older runs say they ran on an older graph. A worker that exits on its",
    "own is restarted the same way. --inspect starts the worker with the Node inspector on 127.0.0.1.",
    "--debug-port <n> starts debugpy in the Python LangGraph bridge child on 127.0.0.1:<n> (loopback only, unlike",
    "langgraph dev, which binds all interfaces); --wait-for-client holds the child until a debugger attaches.",
    "Manifest env (a dotenv file or a map) is applied in the worker before any entry module loads and only",
    `reaches execution: every response body has its values of ${STUDIO_MIN_REDACTED_LENGTH} or more characters replaced (shorter ones`,
    "are left alone, as in core's secret redaction). All entries share the worker's environment.",
    `Runs are kept in the SQLite dev store ${DEFAULT_STUDIO_STORE_PATH}: every checkpoint is saved as it happens.`,
    `Use Continue to resume an interrupted run from its last checkpoint.\n${STUCK_APPROVAL_RECOVERY_HELP}`,
    "The API is at /studio/v1 (OpenAPI at /studio/v1/openapi.json, rendered at /docs). --tunnel forwards traffic through Cloudflare;",
    "otherwise nothing is sent to another host, except traces go to Future AGI with FI_API_KEY and FI_SECRET_KEY unless OMEGA_FI_TRACING=off.",
    `In a terminal, omega dev opens Studio in your browser on port ${DEFAULT_STUDIO_PORT}, else the next free one that browsers`,
    "open (never one Firefox or Safari refuse, such as 4190), prints a short",
    "summary, and answers o (open Studio again) and q (stop); --no-open leaves the browser alone and prints the link to",
    "open. A script or CI (output that is not a terminal) gets the full listing and the link instead, and no browser; that output leaves the key out of each link, says where the key is (.omega/studio.key, OMEGA_STUDIO_TOKEN or --token-file) and gives the echo command that prints a working link.",
    "Unless OMEGA_STUDIO_TOKEN supplies a 43-character base64url key without a key-file write, each project keeps one 256-bit key in .omega/studio.key (readable only by you), so a link carrying that key",
    "keeps working when omega dev starts again on the same host and port with the key unchanged; --new-key",
    "replaces it for the new server, which refuses older links; other instances still running keep their keys. The link carries it in its fragment",
    "(http://127.0.0.1:<port>/#t=<key>) and every API request carries it as Authorization: Bearer; it is never put",
    "on a command line. Studio binds loopback only; --tunnel opts into public HTTPS forwarding without changing --host.",
    "The tunnel origin is allowed for this run only; the Studio key is still required. Other browser origins need --allow-origin.",
    "Install cloudflared or set OMEGA_TUNNEL_COMMAND to its executable path. Ctrl+C closes the tunnel.",
    "No page may frame Studio unless --embed-origin names its origin,",
    "or Future AGI is configured (FI_APP_URL, or FI_API_KEY and FI_SECRET_KEY for https://app.futureagi.com); then the",
    "start also prints an \"Open in Future AGI\" link.",
    "Ended runs older than 30 days, or beyond 2 GB, are removed, a chat only as a whole, by the age of its last message; running,",
    "waiting, paused and interrupted runs are always kept, and so is a chat with one of them.",
    "What calls say (prompts, model text, tool arguments and results) is kept in the dev store for the Calls",
    "tab; a tunnel lets authenticated remote clients read it. --content-lane=off drops it from call events and streams no model text.",
    "Run state is kept on either lane, because Continue and the audit trail need it: the run's input, each",
    "step's output (an agent step's output is its final reply), and a tool call waiting for a person with its",
    "arguments, edits and receipts. Each run's trace (ids, counts and times) is kept beside the store in",
    "traces/<run>.json. The trace omits prompts and model text but can contain error text.",
    "A run's stream can be read in modes (values, updates, messages, custom, tasks, checkpoints, debug, events).",
    "A run request may set multitaskStrategy, onDisconnect, afterSeconds and durability; --max-concurrent-runs",
    "makes further runs wait as Queued, and after a restart those queued and delayed runs start again unless --queued-runs-on-restart=cancel. With OMEGA_STUDIO_TOKEN, omit --token-file to avoid an export and rotate the environment value instead of --new-key.",
    "",
    "Options:",
    ...rows
  ].join("\n");
}

/** The `omega dev` usage line (also the `omega dev` line of `omega help --all`). */
// The synopsis lives in ../studio-dev-usage.ts, which imports nothing, so `fullHelpText` reads it without loading @omega/studio.
import { studioDevUsage } from "../studio-dev-usage.js";
export { studioDevUsage };

export async function studioDevCommand(args: readonly string[]): Promise<void> {
  if (runStudioExportLockReclaim(args)) return;
  if (hasObservationFlags(args)) { await observedDevCommand(args); return; }
  let parsed: StudioDevArgs;
  try {
    parsed = parseStudioDevArgs(args);
  } catch (error) {
    const message = error instanceof Error ? error.message : String(error);
    if (message === studioDevHelp()) {
      process.stdout.write(`${message}\n`);
      return;
    }
    throw error;
  }
  const print = (line: string) => { process.stdout.write(`${line}\n`); };
  await withDevTunnel(parsed, print, async (handle) => {
    // A person at a terminal gets the four lines, the browser and the o and q keys; a script gets the full listing.
    if (process.stdout.isTTY === true) { await runStudioDevInTerminal(handle, parsed, print); return; }
    printStudioDevStart(handle.server, parsed.storePath, print, parsed.tokenFile, handle.worker, {
      key: handle.key.origin, keyNote: handle.key.note, keyShared: handle.key.shared, pageOff: pageIsOff(parsed),
      ...(parsed.platformOrigin === undefined ? {} : { platformOrigin: parsed.platformOrigin })
    });
    await handle.wait;
  });
}

/** Own the tunnel on both command paths; only announce readiness once origin admission succeeds. */
async function withDevTunnel(parsed: StudioDevArgs, print: (line: string) => void, serve: (handle: Awaited<ReturnType<typeof startStudioDev>>) => Promise<void>): Promise<void> {
  const enabled = Object.hasOwn(parsed, "tunnel") && parsed.tunnel === true;
  // Without a tunnel, preserve the original command lifecycle and cleanup ownership.
  if (!enabled) { await serve(await startStudioDev(parsed, { print })); return; }
  let buffering: boolean = true;
  const lines: string[] = [];
  const emit = (line: string) => { if (buffering) lines.push(line); else print(line); };
  const handle = await startStudioDev(parsed, { print: emit });
  const controller = new AbortController();
  void handle.wait.then(() => controller.abort(), () => controller.abort());
  let tunnel: Awaited<ReturnType<typeof startDevTunnel>> | undefined;
  try {
    if (enabled) {
      const door = visitorPortOf(handle.server); if (door === undefined) throw new Error("This Studio server has no door for a dev tunnel.");
      tunnel = await startDevTunnel({ host: handle.server.host, port: door, env: process.env, io: { print: emit }, signal: controller.signal });
      const admit = Object.hasOwn(handle, "allowRuntimeOrigin") ? handle.allowRuntimeOrigin : undefined;
      if (admit === undefined) throw new Error("This Studio server cannot admit a dev tunnel origin.");
      admit(tunnel.url);
    }
    if (controller.signal.aborted) { await handle.wait; return; }
    buffering = false;
    for (const line of lines) print(line);
    lines.length = 0;
    await serve(handle);
  } catch (error) {
    process.exitCode = 1; controller.abort(); tunnel?.stop();
    await handle.close().catch(() => undefined); throw error;
  } finally { controller.abort(); tunnel?.stop(); }
}

async function observedDevCommand(args: readonly string[]): Promise<void> {
  let handle: Awaited<ReturnType<typeof startStudioDev>> | undefined;
  let parsing = true;
  let tunnelOwnsCleanup = false;
  try {
    const parsed = parseStudioDevArgs(args); parsing = false;
    tunnelOwnsCleanup = Object.hasOwn(parsed, "tunnel") && parsed.tunnel === true;
    // A1: the legacy terminal UI can persist an authenticated forwarding page even
    // with --no-open (the open key remains). Observed mode permits only non-TTY stdout.
    if (process.stdout.isTTY === true) {
      const { ObservationError } = await import("./dev-observation.js"); throw new ObservationError("OBS_SCOPE_REFUSED");
    }
    // Pre-existing private authentication handoff only; never a reducer/control payload.
    const print = (line: string) => { process.stdout.write(`${line}\n`); };
    await withDevTunnel(parsed, print, async (started) => {
      handle = started;
      printStudioDevStart(started.server, parsed.storePath, print, parsed.tokenFile, started.worker, {
        key: started.key.origin, keyNote: started.key.note, keyShared: started.key.shared, pageOff: pageIsOff(parsed),
        ...(parsed.platformOrigin === undefined ? {} : { platformOrigin: parsed.platformOrigin })
      });
      await started.wait;
    });
  } catch (error) {
    process.exitCode = 1;
    // A terminal/start/wait rejection is a failure, not permission for a successful exit.
    if (handle !== undefined && !tunnelOwnsCleanup) await handle.close().catch(() => undefined);
    // Only the typed, immutable parent preflight refusal may bypass observation masking.
    // Never trust message text or a delegated code alone; print/wait failures stay masked.
    if (!parsing && handle === undefined && StudioTypeScriptNodeVersionRefusal.is(error) &&
      error.code === "ERR_STUDIO_TYPESCRIPT_NODE_VERSION") {
      process.stderr.write(`${error.message}\n`);
      return;
    }
    let code = "OBS_OPTIONS_REFUSED";
    if (!parsing) {
      try { const { observationError } = await import("./dev-observation.js"); code = observationError(error).code; }
      catch { code = "OBS_TRANSPORT_REFUSED"; }
    }
    process.stderr.write(`${code}\n`);
  }
}

function requiredValue(args: readonly string[], index: number, flag: string): string {
  const value = args[index];
  if (value === undefined || value.startsWith("--")) throw new Error(`${flag} requires a value`);
  return value;
}

function parsePort(value: string): number {
  if (!/^\d+$/.test(value)) throw new Error(`--port must be an integer from 0 to 65535, got ${JSON.stringify(value)}`);
  const port = Number(value);
  if (!Number.isSafeInteger(port) || port < 0 || port > 65535) throw new Error(`--port must be an integer from 0 to 65535, got ${JSON.stringify(value)}`);
  return port;
}

function parseStorePath(value: string): string {
  if (/\.json$/i.test(value)) {
    throw new Error(`--store now names the SQLite dev store (default ${DEFAULT_STUDIO_STORE_PATH}). ` +
      `To list the runs of an older JSON run file read-only, pass it as --legacy-store ${value}.`);
  }
  return value;
}

function parseOrigin(value: string, flag = "--allow-origin"): string {
  try { return normalizeStudioOrigin(value); }
  catch (error) { throw new Error(`${flag} ${error instanceof Error ? error.message : String(error)}`); }
}

function parseReload(value: string): StudioReloadMode {
  if (!(STUDIO_RELOAD_MODES as readonly string[]).includes(value)) {
    throw new Error(`--reload takes ${STUDIO_RELOAD_MODES.join(", ")}; got ${JSON.stringify(value)}`);
  }
  return value as StudioReloadMode;
}

/** `--inspect=<port>`, or a loopback `host:port`; the inspector never listens beyond this machine. */
function parseInspectPort(value: string): number {
  const match = value.match(/^(?:(127\.0\.0\.1|localhost):)?(\d{1,5})$/);
  const port = match === null ? Number.NaN : Number(match[2]);
  if (!Number.isInteger(port) || port > 65535) {
    throw new Error(`--inspect takes a port from 0 to 65535 (the inspector listens on 127.0.0.1 only), got ${JSON.stringify(value)}`);
  }
  return port;
}

function parseQueuedRunsOnRestart(value: string): "resume" | "cancel" {
  if (value !== "resume" && value !== "cancel") {
    throw new Error(`--queued-runs-on-restart takes resume or cancel; got ${JSON.stringify(value)}`);
  }
  return value;
}

/** `--debug-port <n>`, or a loopback `host:port`; debugpy never listens beyond this machine. */
function parseDebugPort(value: string): number {
  const match = value.match(/^(?:(127\.0\.0\.1|localhost):)?(\d{1,5})$/);
  const port = match === null ? Number.NaN : Number(match[2]);
  if (!Number.isInteger(port) || port < 1 || port > 65535) {
    throw new Error(`--debug-port takes a port from 1 to 65535 (debugpy listens on 127.0.0.1 only), got ${JSON.stringify(value)}`);
  }
  return port;
}

function parsePositive(value: string, flag: string): number {
  if (!/^\d+$/.test(value) || Number(value) < 1 || !Number.isSafeInteger(Number(value))) {
    throw new Error(`${flag} takes a positive integer, got ${JSON.stringify(value)}`);
  }
  return Number(value);
}


function parseRouteGroups(value: string): StudioRouteGroup[] {
  const groups = value.split(",").map((item) => item.trim()).filter((item) => item !== "");
  const unknown = groups.find((item) => !(STUDIO_OPTIONAL_ROUTE_GROUPS as readonly string[]).includes(item));
  if (unknown !== undefined) throw new Error(`--disable-routes takes ${STUDIO_OPTIONAL_ROUTE_GROUPS.join(", ")}; got ${JSON.stringify(unknown)}`);
  return groups as StudioRouteGroup[];
}

function studioExportReclaimFlag(): DevFlag {
  return {
    names: ["--reclaim-export-lock"], value: "<generation>",
    help: "explicit recovery only: after confirming no omega dev uses this store on any machine or PID namespace, copy the generation id from the refusal and run omega dev --reclaim-export-lock <generation> --token-file <path>; removes only that generation and exits without starting Studio or changing the export; rerun omega dev to publish; refuses a changed, missing or malformed generation and anonymous legacy locks; combine only with --token-file, once each (space or = syntax); no lease, heartbeat or filesystem-locality inference",
    apply: (draft, value) => { draft.reclaimExportLock = validateStudioExportLockGeneration(value); }
  };
}

// Maintenance is dispatched before project/env parsing, worker/server/store startup or key lookup.
// Sharing the flag table keeps authored help and value validation on the ordinary dev surface.
function runStudioExportLockReclaim(args: readonly string[]): boolean {
  if (!args.some((arg) => arg.split("=", 1)[0] === "--reclaim-export-lock")) return false;
  if (args.includes("--help") || args.includes("-h")) { process.stdout.write(`${studioDevHelp()}\n`); return true; }
  const draft: DevArgsDraft = { host: DEFAULT_HOST, disabled: [], origins: [], embedders: [], reload: "restart", open: false, newKey: false };
  const seen = new Set<string>();
  for (let index = 0; index < args.length; index++) {
    const arg = args[index]!; const equals = arg.indexOf("=");
    const name = equals > 0 ? arg.split("=", 1)[0]! : arg;
    if ((name !== "--reclaim-export-lock" && name !== "--token-file") || seen.has(name)) {
      throw new Error("Export lock recovery accepts only --reclaim-export-lock and --token-file, once each; no startup options.");
    }
    seen.add(name);
    const flag = DEV_FLAGS.find((item) => item.names.includes(name))!;
    flag.apply(draft, equals > 0 ? arg.slice(equals + 1) : requiredValue(args, ++index, name));
  }
  if (draft.reclaimExportLock === undefined || draft.tokenFile === undefined || draft.tokenFile.trim() === "") {
    throw new Error("Export lock recovery requires --reclaim-export-lock <generation> and --token-file <path> from the refusal.");
  }
  reclaimStudioExportLock(draft.tokenFile, draft.reclaimExportLock);
  process.stdout.write("Confirmed Studio export lock generation removed. No export was changed and Studio was not started; rerun omega dev to publish.\n");
  return true;
}

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { reclaimStudioExportLock, validateStudioExportLockGeneration } from "./studio-export-lock.js";

function currentDirectory(): string {
  try { return process.cwd(); } catch (error) { if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error; throw new Error("The current directory was removed: change to a project directory and run the command again."); }
}

const STUCK_APPROVAL_RECOVERY_HELP = "A workflow approval can stay waiting after a worker exit.\n" +
  'If retrying the approval returns HTTP 409 invalid_run with\n' +
  '"Workflow run <runId> is already being resumed by another caller.",\n' +
  'see "A worker exit can strand a workflow approval claim":\n' +
  omegaDocsUrl("help/known-issues#a-worker-exit-can-strand-a-workflow-approval-claim");

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { pageIsOff } from "./dev-page-off.js";
