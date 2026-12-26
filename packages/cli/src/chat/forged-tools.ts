/**
 * Phase N-FLEET forge (execution slice) — inline-code forged tools that EXECUTE as a SUBPROCESS in the governed
 * sandbox (never in-process eval). A text-only member writes a tool AND ITS TESTS as TEXT via a `FORGED_TOOL:` marker;
 * post-turn it is parsed → admitted (forge-admission firewall) → its tests RUN in the sandbox, with the network
 * denied, after the session's approval, and must pass (forged-tool-tests.ts) → persisted with a test-result digest;
 * then it is a callable tool run as a `node` SUBPROCESS.
 *
 * GOVERNANCE — honest scope (do not overclaim):
 *  - admission firewall (forge-admission.ts) — best-effort regex; BYPASSABLE (`process['en'+'v']`), so NOT relied on
 *    as the boundary;
 *  - ENV-SCRUBBED subprocess — the LOAD-BEARING layer: the caller MUST pass a sandbox with `inheritEnv:false` so the
 *    child's `process.env` has NO secrets (PATH/HOME only). Then an obfuscated env read finds nothing to steal;
 *  - Node's permission model — when the sandbox's own `node` (asked once per sandbox: its version and the
 *    directory a command starts in) has a stable `--permission` (22.13+, 23.5+), the child runs as
 *    `node --permission --allow-fs-read=<that absolute directory>`: it may read only the sandbox root, and may
 *    not write files, spawn child processes, start workers or load native addons. On an older Node, or one
 *    that cannot be asked, nothing runs, neither a call nor a test, and the error says why.
 *    In chat the sandbox (team-tool-sandbox.ts) runs the Node that runs Omega, which has the model;
 *    in chat, `.env`, `secrets`, `.ssh` and the credential stores in it are closed too (team-tool-closed-files.ts).
 *    A symlink inside that directory that leads out of it would defeat this (Node follows it), so a prelude
 *    (forge-symlink-guard.ts) first refuses the run when any link under the root leaves it;
 *  - sandbox command/timeout policy — bounds the `node` invocation + runtime.
 * Network: a member's TESTS run with it denied (FORGE_TEST_NETWORK_DENY); a CALL has the network of
 * its sandbox, in chat the one chat's own commands have (a `node` whose permission model has `--allow-net` denies it by itself).
 * So: "runs in a scrubbed-env, read-confined subprocess", NOT "fully sandboxed". See forge-admission.ts.
 *
 * Contract: `code` defines `function run(input) { … }` (sync or async) returning a JSON-serializable value; input
 * is passed as one JSON argv, and the output is the JSON the program writes to stdout.
 */
import { createHash } from "node:crypto";
import path from "node:path";
import { attachedToolAnnotations, type ToolAnnotations, type ToolDefinition, type JsonValue } from "@omega/core";
import { admitForgedTool } from "./forge-admission.js";
import { forgeLinkAllowList, forgeLinkGuardPrelude } from "./forge-symlink-guard.js";

export interface ForgedTool {
  readonly name: string;
  readonly description: string;
  /** Self-contained JS defining `function run(input)` (sync or async). */
  readonly code: string;
  readonly inputSchema?: Record<string, unknown>;
  /** The member's own tests: 1 to 8, every one must run in the sandbox and pass before the tool is saved. */
  readonly tests?: readonly ForgedToolTest[];
  /** Written by the store once every test passed (`forgedToolTestDigest`); the record is attached only while it matches. */
  readonly testResultDigest?: string;
}
/** Parse `FORGED_TOOL: {json}` markers (one per line). Requires name+description+code; keeps `tests` for the gate. */
export function parseForgedTools(artifact: string): readonly ForgedTool[] {
  const out: ForgedTool[] = [];
  for (const line of artifact.split(/\r?\n/)) {
    const trimmed = line.trim();
    if (!trimmed.startsWith("FORGED_TOOL:")) continue;
    try {
      const parsed = JSON.parse(trimmed.replace(/^FORGED_TOOL:\s*/, "")) as Partial<ForgedTool>;
      if (typeof parsed.name === "string" && parsed.name.trim().length > 0 &&
          typeof parsed.description === "string" && parsed.description.trim().length > 0 &&
          typeof parsed.code === "string" && parsed.code.trim().length > 0) {
        out.push({
          name: parsed.name.trim(),
          description: parsed.description.trim(),
          code: parsed.code,
          ...(parsed.inputSchema !== undefined && typeof parsed.inputSchema === "object" ? { inputSchema: parsed.inputSchema as Record<string, unknown> } : {}),
          ...(parsed.tests !== undefined ? { tests: parsed.tests } : {}) // checked by forgedToolTestsProblem, never trusted here
        });
      }
    } catch {
      // malformed marker → ignore (the prose artifact stays authoritative)
    }
  }
  // de-dupe by name (last wins) so a re-forge replaces the prior in one artifact
  const byName = new Map<string, ForgedTool>();
  for (const t of out) byName.set(t.name, t);
  return [...byName.values()];
}

/** Minimal sandbox surface (matches core Sandbox.run) so the runner is testable with a fake. */
export interface ForgeSandbox {
  /** Files of the workspace this code may not read (team-tool-closed-files.ts): the link check leaves them out, and `preload` closes them. */
  readonly closedFiles?: { readonly folders: readonly string[]; readonly preload: string };
  run(command: {
    command: string;
    args?: string[];
    timeoutMs?: number;
    signal?: AbortSignal;
    onStdoutChunk?: (chunk: string) => void;
    onStderrChunk?: (chunk: string) => void;
  }): Promise<{ exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean; cancelled?: boolean }>;
}

export interface ForgeRunResult {
  readonly ok: boolean;
  readonly output?: unknown;
  readonly error?: string;
}

const HARNESS =
  ";(async()=>{try{var __i=JSON.parse(process.argv[1]||'null');" +
  "if(typeof run!=='function'){process.stderr.write('forged tool must define function run(input)');process.exit(4);}" +
  "var __o=await run(__i);process.stdout.write(JSON.stringify(__o===undefined?null:__o));}" +
  "catch(e){process.stderr.write(String(e&&e.message||e));process.exit(3);}})();";

/** True when this Node release has the stable (unflagged) `--permission` model: 22.13+, 23.5+, or 24+. */
export function nodeHasStablePermissionModel(version: string = process.versions.node): boolean {
  const [major = 0, minor = 0] = version.split(".").map((part) => Number.parseInt(part, 10));
  return major >= 24 || (major === 23 && minor >= 5) || (major === 22 && minor >= 13);
}

const defaultWarn = (message: string): void => { process.emitWarning(message); };
/** Each warning sink hears about a missing confinement once (the default sink: once per process). */
const warnedSinks = new WeakSet<(message: string) => void>();
function warnOnce(warn: (message: string) => void, message: string): void {
  if (warnedSinks.has(warn)) return;
  warnedSinks.add(warn);
  warn(message);
}

/** The `node` flags that confine a forged tool to reading `readRoot` (an absolute path: the sandbox root), with no
 *  file writes, child processes, workers or addons. Empty, with a one-time warning, on an older Node (the tool then does not run). */
export function nodePermissionArgs(version: string, readRoot: string, warn: (message: string) => void = defaultWarn): string[] {
  if (nodeHasStablePermissionModel(version)) return ["--permission", `--allow-fs-read=${readRoot}`];
  warnOnce(warn, `Node ${version} in the forge sandbox has no stable --permission model, so it cannot confine a forged tool's file reads and forged tools do not run there. Put Node 22.13 or later first on its PATH.`);
  return [];
}

/** What the sandbox's own `node` reports: its version and the absolute directory a command starts in. */
interface SandboxNode { readonly version: string; readonly cwd: string }

const SANDBOX_NODE_PROBE = "process.stdout.write(JSON.stringify([process.versions.node, process.cwd()]))";
const sandboxNodes = new WeakMap<ForgeSandbox, Promise<SandboxNode | string>>();

/** That report, or in the sandbox's own words why its node did not start ("" when it said nothing). */ async function probeSandboxNode(sandbox: ForgeSandbox): Promise<SandboxNode | string> {
  try {
    const res = await sandbox.run({ command: "node", args: ["-e", SANDBOX_NODE_PROBE], timeoutMs: 10_000 });
    if (res.exitCode !== 0) return (res.stderr ?? "").trim();
    const parsed = JSON.parse(res.stdout ?? "") as unknown;
    if (Array.isArray(parsed) && typeof parsed[0] === "string" && typeof parsed[1] === "string" && path.isAbsolute(parsed[1])) {
      return { version: parsed[0], cwd: parsed[1] };
    }
  } catch (error) { // a sandbox whose node cannot be asked: nothing runs (below), as on an older Node
    if (!(error instanceof SyntaxError)) return error instanceof Error ? error.message : String(error);
  }
  return "";
}

/**
 * The confinement flags for the `node` THIS sandbox runs, which may not be the Node running Omega (the
 * sandbox resolves `node` on its own PATH). Asked once per sandbox; a failed probe is asked again next call.
 */
export async function sandboxNodePermissionArgs(sandbox: ForgeSandbox, warn: (message: string) => void = defaultWarn, notStarted: (why: string) => void = () => undefined): Promise<string[]> {
  let pending = sandboxNodes.get(sandbox);
  if (pending === undefined) {
    pending = probeSandboxNode(sandbox);
    sandboxNodes.set(sandbox, pending);
  }
  const node = await pending;
  if (typeof node === "string") {
    sandboxNodes.delete(sandbox); notStarted(node);
    warnOnce(warn, "The forge sandbox's node did not report its version, so forged tools do not run there.");
    return [];
  }
  return nodePermissionArgs(node.version, node.cwd, warn);
}

/** Execute a forged tool as a `node` SUBPROCESS in `sandbox`, with code generation from strings off (lead ruling 338 Q4). Admission-gated; never runs in-process. */
export async function runForgedTool(sandbox: ForgeSandbox, tool: ForgedTool, input: unknown, timeoutMs = 10_000): Promise<ForgeRunResult> {
  return spawnForgedTool(sandbox, tool, input, { timeoutMs });
}

/**
 * Loaded with `--import` before a member's TEST runs, so the tool's code cannot shadow it: every way a Node
 * program reaches the network (TCP and IPC connect and listen, so http, https, http2, tls, fetch and WebSocket;
 * UDP; DNS) throws "network access is denied in the forge test sandbox (...)". `process.binding`, child
 * processes and workers are already refused by the permission model a test requires, so the native handles
 * cannot be reached around it. A `node` whose permission model has `--allow-net` also denies the network by itself.
 */
export const FORGE_TEST_NETWORK_DENY = [
  'import net from "node:net"; import dgram from "node:dgram"; import dns from "node:dns"; import dnsPromises from "node:dns/promises";',
  "const deny = (what) => function () { throw Object.assign(new Error(`network access is denied in the forge test sandbox (${what})`), { code: \"ERR_ACCESS_DENIED\" }); };",
  'net.Socket.prototype.connect = deny("connect"); net.Server.prototype.listen = deny("listen");',
  'for (const key of ["bind", "connect", "send", "addMembership", "addSourceSpecificMembership"]) dgram.Socket.prototype[key] = deny(`udp ${key}`);',
  "for (const target of [dns, dnsPromises, dns.Resolver.prototype, dnsPromises.Resolver.prototype]) for (const key of Object.getOwnPropertyNames(target)) if (/^(lookup|resolve|reverse)/.test(key) && typeof target[key] === \"function\") target[key] = deny(`dns ${key}`);",
  'for (const key of ["fetch", "WebSocket", "EventSource"]) if (key in globalThis) globalThis[key] = deny(key);'
].join("\n");

/** How a member's test runs: confined or not at all, network denied, output capped, stoppable by the turn. */
export interface ForgedToolTestRun {
  readonly timeoutMs: number;
  /** Standard output and standard error together, in bytes; the run is stopped once it passes this. */
  readonly maxOutputBytes: number;
  readonly signal?: AbortSignal;
}

/** Why a test run stopped short, so the caller can say it exactly. */
export type ForgedToolTestStop = "unconfined" | "timed-out" | "output-cap" | "cancelled";

/**
 * Run a forged tool for ONE test: the same admission check, scrubbed environment, read confinement and link
 * check as a call, plus the network denied (FORGE_TEST_NETWORK_DENY) and an output cap. A sandbox whose node
 * cannot confine reads runs nothing (`stop: "unconfined"`).
 */
export async function runForgedToolTest(sandbox: ForgeSandbox, tool: ForgedTool, input: unknown, run: ForgedToolTestRun): Promise<ForgeRunResult & { readonly stop?: ForgedToolTestStop }> {
  return spawnForgedTool(sandbox, tool, input, { ...run, test: true });
}

async function spawnForgedTool(
  sandbox: ForgeSandbox, tool: ForgedTool, input: unknown,
  options: { readonly timeoutMs: number; readonly test?: true; readonly maxOutputBytes?: number; readonly signal?: AbortSignal }
): Promise<ForgeRunResult & { readonly stop?: ForgedToolTestStop }> {
  const admit = admitForgedTool({ name: tool.name, code: tool.code, description: tool.description });
  if (!admit.ok) return { ok: false, error: admit.reason ?? "rejected by admission firewall" };
  const { timeoutMs } = options;
  let res: { exitCode: number; stdout?: string; stderr?: string; timedOut?: boolean; cancelled?: boolean }, why = "";
  const stop = new AbortController();
  let outputBytes = 0;
  const count = (chunk: string): void => {
    outputBytes += Buffer.byteLength(chunk);
    if (options.maxOutputBytes !== undefined && outputBytes > options.maxOutputBytes && !stop.signal.aborted) stop.abort();
  };
  const signal = options.signal === undefined ? stop.signal : AbortSignal.any([stop.signal, options.signal]);
  try {
    const confinement = await sandboxNodePermissionArgs(sandbox, undefined, (reason) => { why = reason; }), { closedFiles } = sandbox;
    if (confinement.length === 0) return { ok: false, stop: "unconfined", error: why !== "" ? options.test === true ? `the sandbox did not start node for a test (${why})` : `the sandbox did not start node, so the tool did not run: ${why}` : `the forge sandbox's node cannot confine a ${options.test === true ? "test" : "call, so the tool did not run"} (it needs the stable permission model of Node 22.13+, 23.5+ or 24+)` };
    // The link walk is its own spawn, finished before any model code is parsed (see forge-symlink-guard.ts).
    const guard = await sandbox.run({ command: "node", args: [...confinement, "-e", forgeLinkGuardPrelude(undefined, forgeLinkAllowList(confinement[1]?.replace("--allow-fs-read=", "") ?? ""), closedFiles?.folders)], timeoutMs });
    if (guard.exitCode !== 0) return { ok: false, error: (guard.stderr ?? "").trim() || `link check exited ${guard.exitCode}` };
    const preloads = [...(closedFiles !== undefined ? [closedFiles.preload] : []), ...(options.test === true ? [FORGE_TEST_NETWORK_DENY] : [])].flatMap((source) => ["--import", `data:text/javascript,${encodeURIComponent(source)}`]);
    res = await sandbox.run({
      command: "node", args: [...confinement, ...preloads, "--disallow-code-generation-from-strings", "-e", `${tool.code}\n${HARNESS}`, JSON.stringify(input ?? null)], timeoutMs,
      ...(options.test === true ? { signal, onStdoutChunk: count, onStderrChunk: count } : {})
    });
  } catch (err) {
    return { ok: false, error: err instanceof Error ? err.message : String(err) };
  }
  if (options.test === true) {
    if (stop.signal.aborted) return { ok: false, stop: "output-cap", error: `its output passed the ${options.maxOutputBytes} byte cap` };
    if (options.signal?.aborted === true || res.cancelled === true) return { ok: false, stop: "cancelled", error: "the turn was stopped" };
    if (res.timedOut === true) return { ok: false, stop: "timed-out", error: `it ran past ${timeoutMs} ms` };
  }
  if (res.exitCode !== 0) return { ok: false, error: (res.stderr ?? "").trim() || `exited ${res.exitCode}` };
  const raw = res.stdout ?? "";
  try {
    return { ok: true, output: JSON.parse(raw) };
  } catch {
    return { ok: true, output: raw }; // non-JSON stdout → return as text
  }
}

/** What every attached forged tool carries, and the tests' approval request too: core's `attachedToolAnnotations` for a forged tool (risk high, on-risk; the session's mode decides), and who wrote it, for the approval card. */
export const forgedToolAnnotations = (name: string): ToolAnnotations => { const made = attachedToolAnnotations({ kind: "forged", name, approval: { mode: "on-risk", reason: "Runs a forged (model-authored) tool in the sandbox." } }); return { ...made, metadata: { ...made.metadata, writtenBy: "team" } }; };

/** Turn persisted forged tools into callable ToolDefinitions: admitted records whose saved test-result digest matches (`forgedToolRecordProblem`). */
export function forgedToolsAsDefinitions(tools: readonly ForgedTool[], sandbox: ForgeSandbox): readonly ToolDefinition[] {
  return tools.filter((t) => admitForgedTool({ name: t.name, code: t.code, description: t.description }).ok && forgedToolRecordProblem(t) === undefined).map((t) => ({
    name: t.name,
    description: `${t.description} (forged tool — runs in a scrubbed-env subprocess that reads only its sandbox root; network as for chat's own commands)`,
    inputSchema: (t.inputSchema as ToolDefinition["inputSchema"]) ?? { type: "object", additionalProperties: true },
    annotations: forgedToolAnnotations(t.name),
    async execute(input) {
      const r = await runForgedTool(sandbox, t, input);
      return (r.ok ? { ok: true, content: r.output } : { ok: false, error: r.error ?? "forged tool failed" }) as JsonValue;
    }
  }));
}

/** One member-written test: `run(input)` must return exactly `expected` (compared as JSON, key order ignored). */
export interface ForgedToolTest {
  readonly name: string;
  readonly input: unknown;
  readonly expected: unknown;
}

/** A marker may carry at most this many tests, so one marker cannot make the gate spawn without bound. */
export const MAX_FORGED_TOOL_TESTS = 8;

function isWellFormedTest(value: unknown): value is ForgedToolTest {
  if (value === null || typeof value !== "object" || Array.isArray(value)) return false;
  const test = value as Record<string, unknown>;
  return typeof test["name"] === "string" && test["name"].trim().length > 0 && "input" in test && "expected" in test;
}

/** Why `tool`'s tests cannot run, or undefined when it has 1 to MAX_FORGED_TOOL_TESTS well-formed tests. Nothing runs. */
export function forgedToolTestsProblem(tool: ForgedTool): string | undefined {
  const tests: unknown = tool.tests;
  if (!Array.isArray(tests) || tests.length === 0) return 'it has no test: a FORGED_TOOL marker needs "tests", at least one {"name", "input", "expected"}';
  if (tests.length > MAX_FORGED_TOOL_TESTS) return `it has ${tests.length} tests; a marker may carry at most ${MAX_FORGED_TOOL_TESTS}, so none ran`;
  const bad = tests.findIndex((test) => !isWellFormedTest(test));
  return bad >= 0 ? `test ${bad + 1} is malformed: each test needs a "name", an "input" and an "expected"` : undefined;
}

/** JSON with sorted keys, so two values that differ only in key order compare (and digest) equal. */
export function canonicalJson(value: unknown): string {
  if (Array.isArray(value)) return `[${value.map((item) => canonicalJson(item)).join(",")}]`;
  if (value !== null && typeof value === "object") {
    const record = value as Record<string, unknown>;
    return `{${Object.keys(record).sort().map((key) => `${JSON.stringify(key)}:${canonicalJson(record[key])}`).join(",")}}`;
  }
  return JSON.stringify(value ?? null);
}

/**
 * The test-result digest the store saves once every test of `tool` passed: SHA-256 over the record as tested
 * (name, description, code, input schema and tests, as canonical JSON). It detects a record edited after it was
 * saved, or one that drifted; it is not tamper-proof, since anyone who can edit the file can recompute it.
 */
export function forgedToolTestDigest(tool: ForgedTool): string {
  const tested = { protocol: "omega-forged-tool-tests/v1", name: tool.name, description: tool.description, code: tool.code, inputSchema: tool.inputSchema ?? null, tests: tool.tests ?? [] };
  return `sha256:${createHash("sha256").update(canonicalJson(tested)).digest("hex")}`;
}

/**
 * Why a saved record is not attached at start, or undefined when it may be: no test, too many tests, a malformed
 * test, no test-result digest, or a digest that does not match (the tests are not run again at start).
 */
export function forgedToolRecordProblem(tool: ForgedTool): string | undefined {
  const tests: unknown = tool.tests;
  if (!Array.isArray(tests) || tests.length === 0) return "no test";
  if (tests.length > MAX_FORGED_TOOL_TESTS) return `too many tests (${tests.length}; at most ${MAX_FORGED_TOOL_TESTS})`;
  const bad = tests.findIndex((test) => !isWellFormedTest(test));
  if (bad >= 0) return `malformed test (test ${bad + 1} needs a "name", an "input" and an "expected")`;
  if (typeof tool.testResultDigest !== "string") return "no test-result digest (no record of its tests passing)";
  return tool.testResultDigest === forgedToolTestDigest(tool) ? undefined : "digest mismatch (the record changed after its tests passed: edited, or drifted)";
}
