/**
 * PPOLL-SANDBOX-b test support (excluded from the build, like every `*.fixture.ts` this package does not ship, and from
 * the no-proto-reads scan): the optional fields of each hosted adapter's request and options, enumerated from their
 * TypeScript declarations, and one scenario runner per adapter that turns a request and its options into a comparable
 * observation.
 *
 * The adapters (lead ruling 209: `HostedAgentSandbox` and its backends, enumerated from the code): `HostedAgentSandbox`
 * (sandbox.ts, built by `createHostedSandbox`), `HostedSandboxProvider` (provider.ts, with shell.ts, files.ts), the
 * Daytona backend (daytona.ts, with http.ts), the E2B backend (e2b.ts, e2b-connect.ts, http.ts), and the remote-sandbox
 * registration (register.ts) for each service. No network: the two adapters above run over a recording in-process
 * backend, and the services' backends over an in-process stand-in for each service's REST shapes, handed in as `fetch`
 * (the global `fetch` is replaced by the same stand-in for the whole file, so a default URL never leaves the process).
 * Commands run for real with the local `sh`, in a throwaway HOME, and a probe prints what a command was given.
 */
import { spawn } from "node:child_process";
import { mkdtemp, mkdir, readFile, realpath, rm, writeFile, chmod } from "node:fs/promises";
import { readFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import ts from "typescript";
import { createSandbox, type ArtifactFS, type ArtifactRef, type Sandbox, type SandboxPolicy, type SandboxRunCommand } from "@omega/core";
import type { HostedBackend, HostedRunRequest, HostedRunResult } from "../backend.js";
import { createDaytonaSandboxProvider, type DaytonaOptions } from "../daytona.js";
import { createE2BSandboxProvider, type E2BOptions } from "../e2b.js";
import { encodeEnvelope } from "../e2b-connect.js";
import type { FetchLike } from "../http.js";
import { HostedSandboxProvider, createHostedSandboxProvider } from "../provider.js";
import { registerHostedSandboxProviders, type HostedRegistrationOptions } from "../register.js";
import { createDaytonaSandbox, createE2BSandbox, createHostedSandbox, type HostedSandboxOptions } from "../sandbox.js";

// ---------------------------------------------------------------------------------------------------------------------
// The optional fields, from the declarations
// ---------------------------------------------------------------------------------------------------------------------

const HOSTED_SRC = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const CORE_SRC = path.resolve(HOSTED_SRC, "..", "..", "core", "src");
/** The files that declare the request, option and answer types the hosted adapters read. */
export const DECLARATION_FILES = [
  path.join(CORE_SRC, "types.ts"),
  path.join(CORE_SRC, "harness-os", "sandbox", "types.ts"),
  path.join(HOSTED_SRC, "sandbox.ts"),
  path.join(HOSTED_SRC, "provider.ts"),
  path.join(HOSTED_SRC, "backend.ts"),
  path.join(HOSTED_SRC, "http.ts"),
  path.join(HOSTED_SRC, "daytona.ts"),
  path.join(HOSTED_SRC, "e2b.ts"),
  path.join(HOSTED_SRC, "e2b-connect.ts"),
  path.join(HOSTED_SRC, "register.ts")
] as const;

type Declaration = ts.InterfaceDeclaration | ts.TypeAliasDeclaration;
let declarationIndex: Map<string, Declaration> | undefined;
function declarations(): Map<string, Declaration> {
  if (declarationIndex !== undefined) return declarationIndex;
  const index = new Map<string, Declaration>();
  for (const file of DECLARATION_FILES) {
    const source = ts.createSourceFile(file, readFileSync(file, "utf8"), ts.ScriptTarget.Latest, true);
    for (const statement of source.statements) {
      if ((ts.isInterfaceDeclaration(statement) || ts.isTypeAliasDeclaration(statement)) && !index.has(statement.name.text)) {
        index.set(statement.name.text, statement);
      }
    }
  }
  declarationIndex = index;
  return index;
}

interface FieldSets {
  readonly optional: Set<string>;
  readonly required: Set<string>;
}

function memberFields(members: readonly ts.TypeElement[], into: FieldSets): void {
  for (const member of members) {
    if (!ts.isPropertySignature(member) && !ts.isMethodSignature(member)) continue;
    const name = member.name;
    if (!ts.isIdentifier(name) && !ts.isStringLiteral(name)) continue;
    (member.questionToken !== undefined ? into.optional : into.required).add(name.text);
  }
}

function typeFields(node: ts.TypeNode, into: FieldSets): void {
  if (ts.isIntersectionTypeNode(node)) {
    for (const part of node.types) typeFields(part, into);
    return;
  }
  if (ts.isTypeLiteralNode(node)) {
    memberFields(node.members, into);
    return;
  }
  if (ts.isParenthesizedTypeNode(node)) {
    typeFields(node.type, into);
    return;
  }
  if (ts.isTypeReferenceNode(node) && ts.isIdentifier(node.typeName)) {
    const declaration = declarations().get(node.typeName.text);
    if (declaration !== undefined) declarationFields(declaration, into);
  }
}

function declarationFields(declaration: Declaration, into: FieldSets): void {
  if (ts.isInterfaceDeclaration(declaration)) {
    memberFields(declaration.members, into);
    for (const clause of declaration.heritageClauses ?? []) {
      for (const type of clause.types) {
        if (ts.isIdentifier(type.expression)) {
          const parent = declarations().get(type.expression.text);
          if (parent !== undefined) declarationFields(parent, into);
        }
      }
    }
    return;
  }
  typeFields(declaration.type, into);
}

/**
 * The optional fields of a declared interface or type alias (a field some part of the type requires is not optional),
 * or, for `Type.member`, of the type literal that member is declared with (`DaytonaOptions.resources`).
 */
export function optionalFieldsOf(typeName: string): string[] {
  const [name, member] = typeName.split(".");
  const declaration = declarations().get(name!);
  if (declaration === undefined) throw new Error(`No declaration of ${name} in ${DECLARATION_FILES.join(", ")}`);
  const sets: FieldSets = { optional: new Set(), required: new Set() };
  if (member === undefined) declarationFields(declaration, sets);
  else {
    if (!ts.isInterfaceDeclaration(declaration)) throw new Error(`${name} is not an interface`);
    const property = declaration.members.find((entry) => ts.isPropertySignature(entry) && entry.name.getText() === member);
    if (property === undefined || !ts.isPropertySignature(property) || property.type === undefined) throw new Error(`No member ${typeName}`);
    typeFields(property.type, sets);
  }
  return [...sets.optional].filter((field) => !sets.required.has(field)).sort();
}

/**
 * Each adapter's caller-supplied objects (groups) and the declared type each one has. Three kinds of group are objects
 * the adapter is handed by other code rather than by the command's caller: `result` (what the provider's exec answers
 * HostedAgentSandbox), `runRequest` and `request` (what the provider hands its backend, and a backend hands http.ts),
 * and the services' answers (`sandbox`, `toolboxUrl`, `execute`, `created`, and the E2B command stream's messages). A
 * field one of these leaves out must read as absent too.
 */
export const ADAPTER_GROUPS = {
  HostedAgentSandbox: { command: "SandboxRunCommand", options: "HostedSandboxOptions", result: "SandboxExecResult" },
  HostedSandboxProvider: { input: "SandboxExecInput", config: "HostedSandboxProviderOptions", spec: "SandboxWorkspaceSpec", collect: "CollectArtifactsOptions" },
  DaytonaBackend: {
    options: "DaytonaOptions", resources: "DaytonaOptions.resources", runRequest: "HostedRunRequest", request: "HostedRequest",
    sandbox: "SandboxDto", toolboxUrl: "ToolboxUrlDto", execute: "ExecuteDto"
  },
  E2BBackend: {
    options: "E2BOptions", runRequest: "HostedRunRequest", created: "Created", message: "ProcessMessageJson", event: "ProcessEventJson",
    data: "ProcessDataJson", end: "ProcessEndJson", endStream: "EndStreamJson", connectError: "ConnectErrorJson"
  },
  RemoteE2B: { registration: "HostedRegistrationOptions", policy: "SandboxPolicy" },
  RemoteDaytona: { registration: "HostedRegistrationOptions", policy: "SandboxPolicy" }
} as const;
export type AdapterName = keyof typeof ADAPTER_GROUPS;

// ---------------------------------------------------------------------------------------------------------------------
// The local jail, the probe and the recorders
// ---------------------------------------------------------------------------------------------------------------------

/** The probe a command runs: it prints its arguments, its working directory, its stdin and the PPOLL_ variables. */
export const PROBE_NAME = "ppoll-hosted-probe";
const PROBE = [
  "#!/bin/sh",
  "printf 'argv:%s:' \"$#\"; for a in \"$@\"; do printf '%s|' \"$a\"; done; printf '\\n'",
  // Relative to the fixture's top folder, so the output (and its byte count) is the same in any temp folder.
  "p=$(pwd -P); top=${HOME%/home}; printf 'cwd:%s\\n' \"${p#\"$top\"}\"",
  "printf 'stdin:%s\\n' \"$(cat)\"",
  "env | grep -E '^PPOLL_' | LC_ALL=C sort | sed 's/^/env:/'",
  "printf 'probe-stderr\\n' >&2",
  ""
].join("\n");

export interface HostedFixture {
  readonly top: string;
  readonly home: string;
  /** A folder no caller names: an inherited base directory or path points here. */
  readonly other: string;
  readonly probe: string;
  cleanup(): Promise<void>;
}

export async function createHostedFixture(): Promise<HostedFixture> {
  const top = await realpath(await mkdtemp(path.join(tmpdir(), "ppoll-hosted-")));
  const home = path.join(top, "home");
  const other = path.join(top, "other");
  const bin = path.join(top, "bin");
  await mkdir(home);
  await mkdir(other);
  await mkdir(bin);
  const probe = path.join(bin, PROBE_NAME);
  await writeFile(probe, PROBE);
  await chmod(probe, 0o755);
  return { top, home, other, probe, cleanup: () => rm(top, { recursive: true, force: true }) };
}

/** Callbacks that ran, in order (an inherited callback the adapter calls lands here). */
export const CALLS: string[] = [];
export function recorder(name: string): (...args: unknown[]) => undefined {
  return function recorded(): undefined {
    CALLS.push(name);
    return undefined;
  };
}
const own = (value: object, key: string): unknown => (Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined);

/**
 * Run `sh -c script` in the jail with exactly `env` (own entries) plus PATH and HOME. Every option `spawn` reads is set
 * as the fixture's own property, so a polluted `Object.prototype` never changes how the fixture itself starts the shell.
 */
function runInJail(fixture: HostedFixture, script: string, env: Readonly<Record<string, string>>): Promise<{ exitCode: number; stdout: string; stderr: string }> {
  const childEnv = Object.create(null) as Record<string, string>;
  childEnv["PATH"] = `${path.dirname(fixture.probe)}:/usr/bin:/bin:/usr/sbin:/sbin`;
  childEnv["HOME"] = fixture.home;
  childEnv["LC_ALL"] = "C";
  for (const key of Object.keys(env)) childEnv[key] = env[key]!;
  return new Promise((resolve) => {
    const child = spawn("sh", ["-c", script], {
      cwd: fixture.home, env: childEnv, stdio: ["ignore", "pipe", "pipe"], shell: false, detached: false, windowsHide: true,
      signal: undefined, timeout: undefined, killSignal: "SIGKILL", argv0: "sh", uid: undefined, gid: undefined,
      serialization: "json", windowsVerbatimArguments: false
    });
    let stdout = "";
    let stderr = "";
    child.stdout!.on("data", (chunk: Buffer) => (stdout += chunk.toString("utf8")));
    child.stderr!.on("data", (chunk: Buffer) => (stderr += chunk.toString("utf8")));
    const limit = setTimeout(() => child.kill("SIGKILL"), 20_000);
    child.on("close", (code) => {
      clearTimeout(limit);
      resolve({ exitCode: code ?? 137, stdout, stderr });
    });
  });
}

/** Paths, minted ids and nonces normalised, so a clean and a polluted run of the same setup compare equal. */
export function normalise(value: unknown, fixture: HostedFixture): unknown {
  const text = JSON.stringify(value ?? null)
    .split(fixture.top).join("<top>")
    .replace(/\b([A-Za-z0-9_-]*?)-[0-9a-f]{16}\b/gu, "$1-<id>")
    .replace(/\b[0-9a-f]{24}\b/gu, "<nonce>")
    .replace(/\b[0-9a-f]{16}\b/gu, "<id>")
    .replace(/"durationMs":\d+/gu, "\"durationMs\":0")
    .replace(/\/tmp\/omega-stdin-<nonce>/gu, "<stdin-file>");
  return JSON.parse(text) as unknown;
}

/** The wrapper's own `timeout` limit and the facts of one backend run, as the backend was asked. */
function runFacts(request: HostedRunRequest): Record<string, unknown> {
  const script = String(own(request, "script") ?? "");
  const limit = /timeout -k 2 (\d+) /u.exec(script);
  const env = own(request, "env") as Record<string, string> | undefined;
  return {
    kind: limit === null ? "plain" : "exec",
    ...(limit === null ? {} : { limitSec: Number(limit[1]) }),
    timeoutSec: own(request, "timeoutSec") ?? null,
    envKeys: env === undefined ? null : Object.keys(env).sort(),
    signal: Object.hasOwn(request, "signal")
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// A recording in-process backend (HostedAgentSandbox, HostedSandboxProvider)
// ---------------------------------------------------------------------------------------------------------------------

export interface BackendLog {
  readonly calls: unknown[];
}

function localBackend(fixture: HostedFixture, log: BackendLog): HostedBackend {
  return {
    service: "ppoll",
    networkBlocked: false,
    async create() {
      log.calls.push("create");
      return "sbx-ppoll";
    },
    async run(id: string, request: HostedRunRequest): Promise<HostedRunResult> {
      log.calls.push({ run: runFacts(request) });
      const script = String(own(request, "script")), listing = /^find (.+) -type f \| head -n (\d+) \| LC_ALL=C sort$/su.exec(script);
      // This stand-in's file system lists a workspace's files in name order. `find` lists them in the file system's own
      // order, which differs between macOS and Linux file systems (and between Linux ones), and collectArtifacts keeps the
      // first maxFiles it lists (and sorts them), so the host's own order would make which file is collected depend on it.
      const run = listing === null ? script : `find ${listing[1]} -type f | LC_ALL=C sort | head -n ${listing[2]} | LC_ALL=C sort`;
      const done = await runInJail(fixture, run, (own(request, "env") ?? {}) as Record<string, string>);
      return { exitCode: done.exitCode, output: done.stdout + done.stderr };
    },
    async writeFile(id: string, file: string, bytes: Uint8Array) {
      log.calls.push({ writeFile: file });
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
    },
    async readFile(id: string, file: string) {
      log.calls.push({ readFile: file });
      return new Uint8Array(await readFile(file));
    },
    async remove(id: string) {
      log.calls.push({ remove: id });
    }
  };
}

/** A provider whose `createWorkspace` also records the spec it was handed (its own fields only). */
function recordingProvider(provider: HostedSandboxProvider, log: BackendLog): HostedSandboxProvider {
  const createWorkspace = provider.createWorkspace.bind(provider);
  Object.defineProperty(provider, "createWorkspace", {
    value: (spec?: object) => {
      log.calls.push({ createWorkspace: spec === undefined ? null : Object.keys(spec).sort() });
      return createWorkspace(spec);
    },
    writable: true, enumerable: false, configurable: true
  });
  return provider;
}

function memoryArtifacts(log: BackendLog): ArtifactFS {
  return {
    async put(bytes: Uint8Array, meta?: { kind?: string; label?: string; metadata?: unknown }) {
      log.calls.push({ artifact: { bytes: bytes.length, label: meta === undefined ? null : own(meta, "label") ?? null, metadata: meta === undefined ? null : own(meta, "metadata") ?? null } });
      return { id: `art-${log.calls.length}` } as unknown as ArtifactRef;
    }
  } as unknown as ArtifactFS;
}

// ---------------------------------------------------------------------------------------------------------------------
// The services, in process
// ---------------------------------------------------------------------------------------------------------------------

/** A key and a token for the stand-ins, built from constants (no secret-shaped literal). */
export const DAYTONA_KEY = ["ppoll", "daytona", "fixture"].join("-");
export const E2B_KEY = ["ppoll", "e2b", "fixture"].join("-");
const ENVD_TOKEN = ["ppoll", "envd", "fixture"].join("-");

/** What a stand-in service leaves out of an answer, or does differently, for one scenario. */
export interface ServiceShape {
  /** Fields left out of an answer, as `answer.field` (`sandbox.state`, `execute.exitCode`, `created.domain`, `end.exitCode` ...). */
  readonly omit?: readonly string[];
  /** Polls that answer `creating` before Daytona's sandbox is `started` (default 0: the create answers `started`). */
  readonly creatingPolls?: number;
  /** Daytona's create answers this state instead (`error`). */
  readonly createState?: string;
  /** The E2B command stream ends with this Connect error instead of an `end` event. */
  readonly streamError?: { readonly code?: string; readonly message?: string };
  /** E2B's agent also streams a stderr-only data event (its own output, not the wrapper's framed streams). */
  readonly stderrFrame?: boolean;
}

interface FakeService {
  readonly requests: unknown[];
  readonly fetch: FetchLike;
}

const keyLabel = (value: string | undefined): string | null =>
  value === undefined ? null : value === `Bearer ${DAYTONA_KEY}` || value === DAYTONA_KEY || value === E2B_KEY ? "<fixture key>"
    : value === ENVD_TOKEN ? "<fixture token>" : "<other credential>";

/** A minimal answer with the members http.ts reads (no undici object is built, so nothing it reads can be polluted). */
function answer(status: number, body: string | Uint8Array): Response {
  const bytes = typeof body === "string" ? new TextEncoder().encode(body) : body;
  return {
    ok: status >= 200 && status < 300,
    status,
    arrayBuffer: async () => bytes.buffer.slice(bytes.byteOffset, bytes.byteOffset + bytes.byteLength),
    text: async () => new TextDecoder().decode(bytes)
  } as unknown as Response;
}

function drop(record: Record<string, unknown>, kind: string, shape: ServiceShape): Record<string, unknown> {
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(record)) if (!(shape.omit ?? []).includes(`${kind}.${key}`)) out[key] = record[key];
  return out;
}

/** Header names and the credential each carries, as labels. */
function headerFacts(init: RequestInit | undefined): Record<string, unknown> {
  const headers = (init === undefined ? undefined : own(init, "headers")) as Record<string, string> | undefined;
  const out: Record<string, unknown> = {};
  for (const name of Object.keys(headers ?? {}).sort()) {
    const value = headers![name]!;
    out[name] = /authorization|api-key|access-token/iu.test(name) ? (value.startsWith("Basic ") ? "<basic>" : keyLabel(value)) : value;
  }
  return out;
}

async function bodyBytes(body: unknown): Promise<Uint8Array> {
  if (body === undefined || body === null) return new Uint8Array();
  if (typeof body === "string") return new TextEncoder().encode(body);
  if (body instanceof Uint8Array) return body;
  if (body instanceof FormData) {
    const file = body.get("file");
    return file instanceof Blob ? new Uint8Array(await file.arrayBuffer()) : new Uint8Array();
  }
  return new TextEncoder().encode(String(body));
}

function daytonaService(fixture: HostedFixture, shape: ServiceShape): FakeService {
  const requests: unknown[] = [];
  let polls = 0;
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = String((init === undefined ? undefined : own(init, "method")) ?? "GET");
    const rawBody = init === undefined ? undefined : own(init, "body");
    const bytes = await bodyBytes(rawBody);
    const json = rawBody !== undefined && typeof rawBody === "string" ? JSON.parse(rawBody) as Record<string, unknown> : undefined;
    const record: Record<string, unknown> = { method, host: url.host, path: url.pathname, headers: headerFacts(init), body: rawBody === undefined ? null : json ?? `<${bytes.length} bytes>` };
    if (json !== undefined && typeof json["command"] === "string") {
      const command = json["command"];
      const limit = /timeout -k 2 (\d+) /u.exec(command);
      record.body = { envs: Object.keys((json["envs"] ?? {}) as object).sort(), timeout: json["timeout"] ?? null, ...(limit === null ? {} : { limitSec: Number(limit[1]) }) };
    }
    requests.push(record);
    if (method === "POST" && url.pathname.endsWith("/sandbox")) {
      return answer(200, JSON.stringify(drop({ id: "sbx-daytona", state: shape.createState ?? ((shape.creatingPolls ?? 0) > 0 ? "creating" : "started"), toolboxProxyUrl: "https://toolbox.ppoll.invalid/toolbox" }, "sandbox", shape)));
    }
    if (method === "GET" && /\/sandbox\/[^/]+\/toolbox-proxy-url$/u.test(url.pathname)) {
      return answer(200, JSON.stringify(drop({ url: "https://toolbox.ppoll.invalid/toolbox" }, "toolboxUrl", shape)));
    }
    if (method === "GET" && /\/sandbox\/[^/]+$/u.test(url.pathname)) {
      polls += 1;
      return answer(200, JSON.stringify(drop({ id: "sbx-daytona", state: polls > (shape.creatingPolls ?? 0) ? "started" : "creating" }, "sandbox", shape)));
    }
    if (method === "DELETE") return answer(200, "{}");
    if (method === "POST" && url.pathname.endsWith("/process/execute") && json !== undefined) {
      const done = await runInJail(fixture, String(json["command"]), (json["envs"] ?? {}) as Record<string, string>);
      return answer(200, JSON.stringify(drop({ exitCode: done.exitCode, result: done.stdout + done.stderr }, "execute", shape)));
    }
    const file = url.searchParams.get("path") ?? "";
    if (method === "POST" && url.pathname.endsWith("/files/upload-v2")) {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      return answer(200, "{}");
    }
    if (method === "GET" && url.pathname.endsWith("/files/download")) {
      try {
        return answer(200, new Uint8Array(await readFile(file)));
      } catch {
        return answer(404, JSON.stringify({ message: "file not found" }));
      }
    }
    return answer(404, JSON.stringify({ message: `no route ${method} ${url.pathname}` }));
  };
  return { requests, fetch: fetchImpl };
}

function frame(message: unknown, flags = 0): Uint8Array {
  const out = encodeEnvelope(message);
  out[0] = flags;
  return out;
}

function e2bService(fixture: HostedFixture, shape: ServiceShape): FakeService {
  const requests: unknown[] = [];
  const fetchImpl: FetchLike = async (input, init) => {
    const url = new URL(input);
    const method = String((init === undefined ? undefined : own(init, "method")) ?? "GET");
    const rawBody = init === undefined ? undefined : own(init, "body");
    const bytes = await bodyBytes(rawBody);
    const record: Record<string, unknown> = { method, host: url.host, path: url.pathname, headers: headerFacts(init), body: rawBody === undefined ? null : `<${bytes.length} bytes>` };
    if (method === "POST" && url.pathname === "/v2/sandboxes") {
      record.body = JSON.parse(new TextDecoder().decode(bytes)) as unknown;
      requests.push(record);
      return answer(201, JSON.stringify(drop({ sandboxID: "sbxe2b", envdAccessToken: ENVD_TOKEN, domain: undefined }, "created", shape)));
    }
    if (method === "POST" && url.pathname.endsWith("/process.Process/Start")) {
      const message = JSON.parse(new TextDecoder().decode(bytes.subarray(5))) as { process: { args: string[]; envs?: Record<string, string> } };
      const script = message.process.args[1] ?? "";
      const limit = /timeout -k 2 (\d+) /u.exec(script);
      record.body = { envs: Object.keys(message.process.envs ?? {}).sort(), ...(limit === null ? {} : { limitSec: Number(limit[1]) }) };
      requests.push(record);
      const done = await runInJail(fixture, script, message.process.envs ?? {});
      const parts: Uint8Array[] = [frame({ event: { start: { pid: 1 } } })];
      if (done.stdout.length > 0) parts.push(frame(drop({ event: drop({ data: drop({ stdout: Buffer.from(done.stdout).toString("base64") }, "data", shape) }, "event", shape) }, "message", shape)));
      if (done.stderr.length > 0) parts.push(frame({ event: { data: { stderr: Buffer.from(done.stderr).toString("base64") } } }));
      if (shape.stderrFrame === true) parts.push(frame({ event: { data: { stderr: Buffer.from("agent-stderr").toString("base64") } } }));
      if (shape.streamError !== undefined) parts.push(frame(drop({ error: drop({ ...shape.streamError }, "connectError", shape) }, "endStream", shape), 2));
      else {
        // proto3 JSON omits a zero exitCode, as the real server does.
        parts.push(frame({ event: drop({ end: drop({ ...(done.exitCode === 0 ? {} : { exitCode: done.exitCode }), exited: true }, "end", shape) }, "event", shape) }));
        parts.push(frame({}, 2));
      }
      return answer(200, Buffer.concat(parts));
    }
    requests.push(record);
    const file = url.searchParams.get("path") ?? "";
    if (url.pathname.endsWith("/files") && method === "POST") {
      await mkdir(path.dirname(file), { recursive: true });
      await writeFile(file, bytes);
      return answer(200, "[]");
    }
    if (url.pathname.endsWith("/files") && method === "GET") {
      try {
        return answer(200, new Uint8Array(await readFile(file)));
      } catch {
        return answer(404, JSON.stringify({ message: "file not found" }));
      }
    }
    if (method === "DELETE") return answer(204, "");
    return answer(404, JSON.stringify({ message: "no route" }));
  };
  return { requests, fetch: fetchImpl };
}

/** The stand-in the global `fetch` routes to during a scenario; outside one, a call is refused (never the network). */
let activeService: FakeService | undefined;
export const GLOBAL_FETCH_RECORDS: string[] = [];
export function installGlobalFetch(): () => void {
  const saved = globalThis.fetch;
  globalThis.fetch = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
    if (activeService === undefined) throw new Error(`ppoll-hosted fixture: no stand-in service for ${new URL(url).host}`);
    GLOBAL_FETCH_RECORDS.push(new URL(url).host);
    return activeService.fetch(url, init);
  }) as typeof fetch;
  return () => {
    globalThis.fetch = saved;
  };
}

// ---------------------------------------------------------------------------------------------------------------------
// Scenarios
// ---------------------------------------------------------------------------------------------------------------------

/** The caller's objects for one run: each a record (copied into a plain object) or a function building any shape. */
export interface ScenarioSetup {
  readonly command?: Record<string, unknown> | (() => object);
  readonly options?: Record<string, unknown> | (() => object);
  readonly input?: Record<string, unknown> | (() => object);
  readonly config?: Record<string, unknown> | (() => object);
  readonly spec?: Record<string, unknown> | (() => object);
  readonly collect?: Record<string, unknown> | (() => object);
  readonly registration?: Record<string, unknown> | (() => object);
  readonly policy?: Record<string, unknown> | (() => object);
  /** HostedAgentSandbox: a result the provider's exec answers, instead of running the command. */
  readonly result?: Record<string, unknown>;
  /** The stand-in service's shape for this run. */
  readonly service?: ServiceShape;
  /** Host variables set for the run (removed again after it); `null` removes one the host sets. */
  readonly host?: Readonly<Record<string, string | null>>;
  /** Leave the caller's own `apiKey` (or `fetch`) out, so the host's variable (or the global fetch) is the default. */
  readonly withoutOwn?: readonly ("apiKey" | "fetch")[];
}

const build = (value: Record<string, unknown> | (() => object) | undefined, fallback: Record<string, unknown>): Record<string, unknown> =>
  (value === undefined ? { ...fallback } : typeof value === "function" ? value() : { ...value }) as Record<string, unknown>;

async function settle<T>(work: () => Promise<T>): Promise<{ value?: T; threw?: string }> {
  try {
    return { value: await work() };
  } catch (error) {
    return { threw: error instanceof Error ? `${error.name}: ${error.message}` : String(error) };
  }
}

async function withHost<T>(variables: Readonly<Record<string, string | null>> | undefined, work: () => Promise<T>): Promise<T> {
  const saved = new Map<string, string | undefined>();
  for (const [name, value] of Object.entries(variables ?? {})) {
    saved.set(name, Object.hasOwn(process.env, name) ? process.env[name] : undefined);
    if (value === null) delete process.env[name];
    else process.env[name] = value;
  }
  try {
    return await work();
  } finally {
    for (const [name, value] of saved) {
      if (value === undefined) delete process.env[name];
      else process.env[name] = value;
    }
  }
}

/** What a command run answered, without its timings. */
function commandView(result: unknown): unknown {
  if (result === undefined || result === null || typeof result !== "object") return result ?? null;
  const out: Record<string, unknown> = {};
  for (const key of Object.keys(result).sort()) if (key !== "durationMs") out[key] = (result as Record<string, unknown>)[key];
  return out;
}

const PROBE_COMMAND = (fixture: HostedFixture): Record<string, unknown> => ({ command: fixture.probe });

async function hostedAgentSandbox(fixture: HostedFixture, setup: ScenarioSetup): Promise<unknown> {
  CALLS.length = 0;
  const log: BackendLog = { calls: [] };
  const provider = recordingProvider(createHostedSandboxProvider({ backend: localBackend(fixture, log) }), log);
  if (setup.result !== undefined) {
    const answered = setup.result;
    Object.defineProperty(provider, "exec", {
      value: async () => ({ ...answered }), writable: true, enumerable: false, configurable: true
    });
  }
  const options = build(setup.options, {}) as HostedSandboxOptions;
  const outcome = await settle(async () => {
    const sandbox = await createHostedSandbox(provider, options);
    const run = await settle(() => sandbox.run(build(setup.command, PROBE_COMMAND(fixture)) as unknown as SandboxRunCommand));
    await sandbox.dispose?.();
    return { run: run.threw !== undefined ? { threw: run.threw } : commandView(run.value) };
  });
  await provider.close().catch(() => undefined);
  return normalise({ outcome, calls: log.calls, callbacks: [...CALLS] }, fixture);
}

async function hostedSandboxProvider(fixture: HostedFixture, setup: ScenarioSetup): Promise<unknown> {
  CALLS.length = 0;
  const log: BackendLog = { calls: [] };
  const config = build(setup.config, {});
  config.backend = localBackend(fixture, log); // the caller's object keeps its shape (own, class or base fields)
  const provider = createHostedSandboxProvider(config as never);
  const outcome = await settle(async () => {
    const workspace = await provider.createWorkspace(build(setup.spec, {}));
    await writeFile(path.join(workspace.rootDir, "a.txt"), "a");
    await writeFile(path.join(workspace.rootDir, "b.txt"), "b");
    const run = await settle(() => provider.exec(workspace, build(setup.input, PROBE_COMMAND(fixture)) as never, (chunk) => {
      CALLS.push(`observer ${chunk.stream}`);
    }));
    const collected = await settle(() => provider.collectArtifacts(workspace, ["*.txt"], memoryArtifacts(log), build(setup.collect, {})));
    await provider.destroyWorkspace(workspace);
    return {
      workspace: { label: own(workspace, "label") ?? null, dir: path.basename(workspace.rootDir), parent: path.dirname(workspace.rootDir) },
      run: run.threw !== undefined ? { threw: run.threw } : commandView(run.value),
      collected: collected.threw !== undefined ? { threw: collected.threw } : (collected.value ?? []).length
    };
  });
  await provider.close().catch(() => undefined);
  return normalise({ outcome, calls: log.calls, callbacks: [...CALLS] }, fixture);
}

async function serviceRun(fixture: HostedFixture, setup: ScenarioSetup, service: "daytona" | "e2b"): Promise<unknown> {
  CALLS.length = 0;
  GLOBAL_FETCH_RECORDS.length = 0;
  const fake = service === "daytona" ? daytonaService(fixture, setup.service ?? {}) : e2bService(fixture, setup.service ?? {});
  activeService = fake;
  const withoutOwn = new Set(setup.withoutOwn ?? []);
  const options = build(setup.options, {}); // the caller's object keeps its shape (own, class or base fields)
  if (!withoutOwn.has("apiKey") && !Object.hasOwn(options, "apiKey")) options.apiKey = service === "daytona" ? DAYTONA_KEY : E2B_KEY;
  if (!withoutOwn.has("fetch") && !Object.hasOwn(options, "fetch")) options.fetch = fake.fetch;
  try {
    return await withHost(setup.host, async () => {
      const outcome = await settle(async () => {
        const provider = service === "daytona" ? createDaytonaSandboxProvider(options as DaytonaOptions) : createE2BSandboxProvider(options as E2BOptions);
        try {
          const workspace = await provider.createWorkspace({});
          const run = await settle(() => provider.exec(workspace, { command: fixture.probe }));
          return { networkNone: provider.supportsNetworkNone, run: run.threw !== undefined ? { threw: run.threw } : commandView(run.value) };
        } finally {
          await provider.close().catch(() => undefined);
        }
      });
      return normalise({ outcome, requests: fake.requests, global: [...GLOBAL_FETCH_RECORDS], callbacks: [...CALLS] }, fixture);
    });
  } finally {
    activeService = undefined;
  }
}

async function remoteRun(fixture: HostedFixture, setup: ScenarioSetup, service: "daytona" | "e2b"): Promise<unknown> {
  CALLS.length = 0;
  GLOBAL_FETCH_RECORDS.length = 0;
  const fake = service === "daytona" ? daytonaService(fixture, setup.service ?? {}) : e2bService(fixture, setup.service ?? {});
  activeService = fake;
  const withoutOwn = new Set(setup.withoutOwn ?? []);
  const registration = build(setup.registration, {}); // the caller's object keeps its shape (own, class or base fields)
  if (!withoutOwn.has("fetch") && !Object.hasOwn(registration, "fetch")) registration.fetch = fake.fetch;
  const host = { [service === "daytona" ? "DAYTONA_API_KEY" : "E2B_API_KEY"]: service === "daytona" ? DAYTONA_KEY : E2B_KEY, ...(setup.host ?? {}) };
  try {
    return await withHost(host, async () => {
      const remove = registerHostedSandboxProviders(registration as HostedRegistrationOptions);
      try {
        const outcome = await settle(async () => {
          const sandbox: Sandbox = createSandbox(build(setup.policy, { mode: "remote", provider: service }) as unknown as SandboxPolicy);
          try {
            const run = await settle(() => sandbox.run({ command: fixture.probe }));
            return { run: run.threw !== undefined ? { threw: run.threw } : commandView(run.value) };
          } finally {
            await sandbox.dispose?.().catch(() => undefined);
          }
        });
        return normalise({ outcome, requests: fake.requests, global: [...GLOBAL_FETCH_RECORDS], callbacks: [...CALLS] }, fixture);
      } finally {
        remove();
      }
    });
  } finally {
    activeService = undefined;
  }
}

export const RUNNERS: { readonly [A in AdapterName]: (fixture: HostedFixture, setup: ScenarioSetup) => Promise<unknown> } = {
  HostedAgentSandbox: hostedAgentSandbox,
  HostedSandboxProvider: hostedSandboxProvider,
  DaytonaBackend: (fixture, setup) => serviceRun(fixture, setup, "daytona"),
  E2BBackend: (fixture, setup) => serviceRun(fixture, setup, "e2b"),
  RemoteE2B: (fixture, setup) => remoteRun(fixture, setup, "e2b"),
  RemoteDaytona: (fixture, setup) => remoteRun(fixture, setup, "daytona")
};

/**
 * One of the four Daytona and E2B builders (`createDaytonaSandboxProvider`, `createE2BSandboxProvider`,
 * `createDaytonaSandbox`, `createE2BSandbox`) over its stand-in service, with the caller's options object as `options`
 * builds it (own, class or base fields; the stand-in's key and `fetch` are added as its own fields). What a caller can
 * see of the provider and sandbox options: where the workspace is (`baseDir`, in the probe's `cwd`), the wrapper's time
 * limit (`defaultTimeoutMs`), how much output comes back (`maxOutputBytes`), and for a sandbox the seeded file (`files`)
 * and the label its workspace was created with (`label`).
 */
export async function builderRun(
  fixture: HostedFixture,
  service: "daytona" | "e2b",
  builder: "provider" | "sandbox",
  options: () => object
): Promise<unknown> {
  CALLS.length = 0;
  GLOBAL_FETCH_RECORDS.length = 0;
  const fake = service === "daytona" ? daytonaService(fixture, {}) : e2bService(fixture, {});
  activeService = fake;
  const caller = options() as Record<string, unknown>;
  caller["apiKey"] = service === "daytona" ? DAYTONA_KEY : E2B_KEY;
  caller["fetch"] = fake.fetch;
  const labels: unknown[] = [];
  const createWorkspace = Object.getOwnPropertyDescriptor(HostedSandboxProvider.prototype, "createWorkspace")!;
  Object.defineProperty(HostedSandboxProvider.prototype, "createWorkspace", {
    ...createWorkspace,
    value: function (this: HostedSandboxProvider, spec?: object) {
      labels.push(spec === undefined ? null : own(spec, "label") ?? null);
      return Reflect.apply(createWorkspace.value as (spec?: object) => unknown, this, [spec]);
    }
  });
  try {
    const outcome = await settle(async () => {
      if (builder === "provider") {
        const provider = service === "daytona" ? createDaytonaSandboxProvider(caller as DaytonaOptions) : createE2BSandboxProvider(caller as E2BOptions);
        try {
          const workspace = await provider.createWorkspace({});
          const run = await settle(() => provider.exec(workspace, { command: fixture.probe }));
          return { run: run.threw !== undefined ? { threw: run.threw } : commandView(run.value) };
        } finally {
          await provider.close().catch(() => undefined);
        }
      }
      const sandbox = service === "daytona" ? await createDaytonaSandbox(caller as DaytonaOptions) : await createE2BSandbox(caller as E2BOptions);
      try {
        const run = await settle(() => sandbox.run({ command: fixture.probe }));
        const seeded = await settle(() => sandbox.readFile("seeded.txt"));
        return { run: run.threw !== undefined ? { threw: run.threw } : commandView(run.value), seeded: seeded.threw !== undefined ? { threw: "not seeded" } : seeded.value };
      } finally {
        await sandbox.dispose?.().catch(() => undefined);
      }
    });
    const limits = fake.requests.map((request) => (request as { body?: { limitSec?: unknown } }).body?.limitSec).filter((limit) => limit !== undefined);
    return normalise({ outcome, labels, limits }, fixture);
  } finally {
    Object.defineProperty(HostedSandboxProvider.prototype, "createWorkspace", createWorkspace);
    activeService = undefined;
  }
}
