import { createHash, randomUUID } from "node:crypto";
import { chmodSync, lstatSync, mkdirSync, readFileSync, renameSync, statSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { readManagedTelemetry } from "../../../packages/core/src/oss-telemetry/managed.js";
import type { VsCodeApi } from "./vscode-types.js";

export type VsCodeTelemetryEventName = "vscode_activated" | "vscode_command_used" | "$exception";
export type VsCodeTelemetryPrimitive = string | number | boolean;

export type VsCodeTelemetryFetch = (input: string, init: RequestInit) => Promise<{ readonly ok: boolean; readonly status: number }>;

export interface VsCodeTelemetryOptions {
  readonly vscode?: VsCodeApi;
  readonly env?: Readonly<Record<string, string | undefined>>;
  readonly configDir?: string;
  readonly apiKey?: string;
  readonly host?: string;
  readonly fetch?: VsCodeTelemetryFetch;
  readonly allowInTest?: boolean;
  readonly extensionVersion?: string;
}

const DEFAULT_POSTHOG_HOST = "https://us.i.posthog.com";

/** Build defines set by scripts/build.mjs in release builds; empty in source control. Runtime env overrides them. */
declare const __OMEGA_BUILD_POSTHOG_KEY__: string | undefined;
declare const __OMEGA_BUILD_POSTHOG_HOST__: string | undefined;
const BUILD_POSTHOG_KEY: string = typeof __OMEGA_BUILD_POSTHOG_KEY__ === "string" ? __OMEGA_BUILD_POSTHOG_KEY__.trim() : "";
const BUILD_POSTHOG_HOST: string = typeof __OMEGA_BUILD_POSTHOG_HOST__ === "string" ? __OMEGA_BUILD_POSTHOG_HOST__.trim() : "";
const DISABLED_VALUES = new Set(["0", "false", "off", "no", "disabled"]);
const ENABLED_DNT_VALUES = new Set(["1", "true", "yes", "on"]);
const FALSE_CI_VALUES = new Set(["", "0", "false", "off", "no"]);
const UUID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i;
const MAX_EXIT_FLUSH_MS = 500;

export const VSCODE_TELEMETRY_ALLOWLIST: ReadonlyMap<VsCodeTelemetryEventName, ReadonlySet<string>> = new Map<
  VsCodeTelemetryEventName,
  ReadonlySet<string>
>([
  ["vscode_activated", new Set(["acp_mode", "has_custom_command", "has_workspace"])],
  ["vscode_command_used", new Set(["command", "outcome"])],
  [
    "$exception",
    new Set([
      "$exception_type",
      "$exception_message",
      "$exception_stack_trace_raw",
      "$exception_fingerprint",
      "$exception_handled",
      "component"
    ])
  ]
]);

const ALLOWED_COMMANDS = new Set([
  "omega.openChat",
  "omega.attachActiveFile",
  "omega.newSession",
  "omega.cancelTurn",
  "omega.previewDiff",
  "omega.applyDiff"
]);

/** The properties that hold a word, with the words they may hold. The others are yes or no. */
const PROPERTY_WORDS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ["acp_mode", new Set(["default", "auto-edit", "plan", "read-only"])],
  ["command", ALLOWED_COMMANDS],
  ["outcome", new Set(["ok", "error"])]
]);

/** The error classes a report may name; any other is sent as "Error". */
const KNOWN_ERROR_NAMES = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError",
  "AbortError", "TimeoutError", "SystemError", "PayloadTooLargeError"
]);
/** The error codes a report may name, besides those of the operating system. */
const KNOWN_ERROR_CODES = new Set([
  ...Object.keys(os.constants.errno), "ENOTFOUND", "EAI_AGAIN", "ABORT_ERR", "ERR_STREAM_DESTROYED",
  "ERR_STREAM_WRITE_AFTER_END", "ERR_STREAM_PREMATURE_CLOSE", "ERR_INVALID_ARG_TYPE", "ERR_INVALID_ARG_VALUE",
  "ERR_IPC_CHANNEL_CLOSED", "ERR_USE_AFTER_CLOSE"
]);
const KNOWN_COMPONENTS = new Set(["extension", "command.newSession", "acp.bridge"]);
const MESSAGE_NOT_SENT = "message not sent";

function own(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function ownStr(obj: unknown, key: string): string | undefined {
  const val = own(obj, key);
  return typeof val === "string" ? val : undefined;
}

/**
 * What a crash report says of the stack: the lines and columns in this extension's own file, and the number of other
 * frames. The message is cut off first, because a line of it can look like a frame.
 */
function ownFrames(error: Error): { readonly frames: string[]; readonly others: number } {
  const raw = typeof error.stack === "string" ? error.stack : "";
  const start = error.message.length > 0 ? raw.indexOf(error.message) : -1;
  const stack = start === -1 ? raw : raw.slice(start + error.message.length);
  const self = typeof __filename === "string" ? __filename : "";
  const frames: string[] = [];
  let others = 0;
  for (const line of stack.slice(-65_536).split("\n")) {
    if (!/^\s*at\s/.test(line)) continue;
    const place = /:(\d{1,7}):(\d{1,7})\)?$/.exec(line.trimEnd());
    const file = place === null ? "" : line.slice(0, place.index);
    if (place !== null && self.length > 0 && (file.endsWith(`(${self}`) || file.endsWith(` ${self}`)) && frames.length < 20) {
      frames.push(`    at omega-vscode/extension.js:${place[1]}:${place[2]}`);
    } else {
      others += 1;
    }
  }
  return { frames, others };
}

function crashProperties(error: Error, component: string, handled: boolean): Record<string, VsCodeTelemetryPrimitive> {
  const name = KNOWN_ERROR_NAMES.has(error.name) ? error.name : "Error";
  const rawCode = ownStr(error, "code");
  const code = rawCode !== undefined && KNOWN_ERROR_CODES.has(rawCode) ? rawCode : undefined;
  const { frames, others } = ownFrames(error);
  const label = code === undefined ? name : `${name} [${code}]`;
  const count = others === 0 ? [] : [`    (${others} other frame${others === 1 ? "" : "s"})`];
  return {
    $exception_type: name,
    $exception_message: code === undefined ? MESSAGE_NOT_SENT : `${MESSAGE_NOT_SENT} (${code})`,
    $exception_stack_trace_raw: [label, ...frames, ...count].join("\n"),
    $exception_fingerprint: createHash("sha256").update(["vscode", label, ...frames.slice(0, 3)].join("|")).digest("hex").slice(0, 16),
    $exception_handled: handled,
    component: KNOWN_COMPONENTS.has(component) ? component : "extension"
  };
}

function resolveConfigDir(options: VsCodeTelemetryOptions): string {
  const explicit = ownStr(options, "configDir")?.trim();
  if (explicit && explicit.length > 0) return path.resolve(explicit);
  const env = (own(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const omegaHome = ownStr(env, "OMEGA_HOME")?.trim();
  if (omegaHome && omegaHome.length > 0) return path.resolve(omegaHome);
  const home = ownStr(env, "HOME")?.trim() || ownStr(env, "USERPROFILE")?.trim() || os.homedir();
  return path.join(home, ".omega");
}

/** The object in a JSON file: undefined when there is no such file, null when it is there but cannot be read. */
function readJson(filePath: string): Record<string, unknown> | null | undefined {
  try {
    if (!statSync(filePath).isFile()) return null; // reading a pipe could wait for ever
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return typeof parsed === "object" && !Array.isArray(parsed) ? (parsed as Record<string, unknown> | null) : null;
  } catch {
    try {
      return lstatSync(filePath, { throwIfNoEntry: false }) === undefined ? undefined : null;
    } catch (error) {
      return ownStr(error, "code") === "ENOTDIR" ? undefined : null;
    }
  }
}

/** One switch that is there and is not `true` is enough, and so is a file that cannot be read: it may say off. */
function turnsOff(record: Record<string, unknown> | null | undefined): boolean {
  if (record === null) return true;
  return [own(record, "telemetry"), own(own(record, "chat"), "telemetry")].some((value) => value !== undefined && value !== true);
}

/** The host to send to; undefined when one was set that is not a full http(s) address without a user name or password. */
function normalizeHost(raw: string): string | undefined {
  const trimmed = raw.trim();
  if (trimmed.length === 0) return DEFAULT_POSTHOG_HOST;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return undefined;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return undefined;
  }
}

export interface VsCodeTelemetryClient {
  isEnabled(): boolean;
  setVsCodeTelemetryEnabled(enabled: boolean): void;
  capture(event: VsCodeTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean;
  captureCommand(command: string, outcome: "ok" | "error"): boolean;
  captureException(error: unknown, component?: string, handled?: boolean): boolean;
  flush(timeoutMs?: number): Promise<boolean>;
  shutdown(timeoutMs?: number): Promise<void>;
}

export function createVsCodeTelemetryClient(options: VsCodeTelemetryOptions = {}): VsCodeTelemetryClient {
  const env = (own(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const allowInTest = own(options, "allowInTest") === true;
  const vscodeApi = own(options, "vscode") as VsCodeApi | undefined;
  const customFetch = own(options, "fetch") as VsCodeTelemetryFetch | undefined;
  const version = ownStr(options, "extensionVersion") ?? "1.9.0";

  let vscodeHostEnabled = vscodeApi?.env?.isTelemetryEnabled !== false;
  let cachedInstallId: string | undefined;
  let closed = false;
  const queue: Array<{ event: VsCodeTelemetryEventName; distinct_id: string; timestamp: string; properties: Record<string, VsCodeTelemetryPrimitive> }> = [];

  const resolveApiKey = (): string | undefined => {
    const explicit = ownStr(options, "apiKey");
    const fromEnv = ownStr(env, "OMEGA_POSTHOG_KEY")?.trim();
    const raw = explicit !== undefined ? explicit : fromEnv !== undefined && fromEnv.length > 0 ? fromEnv : BUILD_POSTHOG_KEY;
    const trimmed = raw.trim();
    return trimmed && !/\s/.test(trimmed) ? trimmed : undefined;
  };

  const resolveHost = (): string | undefined => {
    const explicit = ownStr(options, "host");
    if (explicit !== undefined && explicit.trim().length > 0) return normalizeHost(explicit);
    const fromEnv = ownStr(env, "OMEGA_POSTHOG_HOST");
    if (fromEnv !== undefined && fromEnv.trim().length > 0) return normalizeHost(fromEnv);
    const managedHost = readManagedTelemetry(env).host;
    if (managedHost !== undefined) return managedHost.length > 0 ? normalizeHost(managedHost) : undefined;
    return normalizeHost(BUILD_POSTHOG_HOST);
  };

  const isEnabled = (): boolean => {
    if (closed) return false;
    if (!vscodeHostEnabled) return false;
    if (vscodeApi?.workspace?.getConfiguration("omega")?.get<boolean>("telemetry.enabled", true) === false) return false;

    const omegaTel = ownStr(env, "OMEGA_TELEMETRY")?.trim().toLowerCase();
    if (omegaTel !== undefined && DISABLED_VALUES.has(omegaTel)) return false;

    const dnt = ownStr(env, "DO_NOT_TRACK")?.trim().toLowerCase();
    if (dnt !== undefined && ENABLED_DNT_VALUES.has(dnt)) return false;

    const offline = ownStr(env, "OMEGA_OFFLINE")?.trim().toLowerCase();
    if (offline !== undefined && !FALSE_CI_VALUES.has(offline)) return false;

    const ci = ownStr(env, "CI")?.trim().toLowerCase();
    if (ci !== undefined && !FALSE_CI_VALUES.has(ci)) return false;

    if (!allowInTest) {
      const nodeEnv = ownStr(env, "NODE_ENV")?.trim().toLowerCase();
      if (nodeEnv === "test") return false;
      for (const testVar of ["VITEST", "JEST_WORKER_ID", "NODE_TEST_CONTEXT"]) {
        const val = ownStr(env, testVar)?.trim().toLowerCase();
        if (val !== undefined && !FALSE_CI_VALUES.has(val)) return false;
      }
    }

    if (readManagedTelemetry(env).off) return false;

    const dir = resolveConfigDir(options);
    const primary = readJson(path.join(dir, "telemetry.json"));
    const cliSwitch = own(primary, "enabled"); // written by `omega telemetry on|off`
    if (turnsOff(primary) || (cliSwitch !== undefined && cliSwitch !== true)) return false;
    if (turnsOff(readJson(path.join(dir, "config.json")))) return false;
    for (const folder of vscodeApi?.workspace?.workspaceFolders ?? []) {
      if (turnsOff(readJson(path.join(folder.uri.fsPath, ".omega", "chat.config.json")))) return false;
    }

    // Events never go to the default host in place of one that was set.
    return resolveHost() !== undefined;
  };

  const getOrCreateInstallId = (): string => {
    if (cachedInstallId !== undefined) return cachedInstallId;
    const dir = resolveConfigDir(options);
    const telPath = path.join(dir, "telemetry.json");
    const primary = readJson(telPath);
    const legacy = readJson(path.join(dir, "config.json"));
    const existing = ownStr(primary, "installId") ?? ownStr(legacy, "installId");
    if (existing !== undefined && UUID_PATTERN.test(existing)) {
      cachedInstallId = existing;
      return existing;
    }
    const fresh = randomUUID();
    cachedInstallId = fresh;
    if (primary === null) return fresh; // never replace a file that may say off
    try {
      mkdirSync(dir, { recursive: true, mode: 0o700 });
      const tmp = path.join(dir, `.telemetry-${randomUUID()}.tmp`);
      writeFileSync(tmp, `${JSON.stringify({ ...(primary ?? {}), installId: fresh, updatedAt: new Date().toISOString() }, null, 2)}\n`, { encoding: "utf8", mode: 0o600 });
      try { chmodSync(tmp, 0o600); } catch { /* ignore */ }
      renameSync(tmp, telPath);
    } catch {
      try { unlinkSync(path.join(dir, `.telemetry-cleanup`)); } catch { /* ignore */ }
    }
    return fresh;
  };

  const enqueue = (event: VsCodeTelemetryEventName, clean: Readonly<Record<string, VsCodeTelemetryPrimitive>>): boolean => {
    if (!isEnabled() || resolveApiKey() === undefined) return false;
    if (queue.length >= 100) queue.shift();
    queue.push({
      event,
      distinct_id: getOrCreateInstallId(),
      timestamp: new Date().toISOString(),
      properties: {
        surface: "vscode",
        omega_version: version,
        runtime: "node",
        os_platform: process.platform,
        os_arch: process.arch,
        sdk_language: "typescript",
        ...clean
      }
    });
    return true;
  };

  /** Only a property of the event, and only a value of its kind, is sent. A crash goes through captureException. */
  const capture = (event: VsCodeTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean => {
    try {
      const allowed = VSCODE_TELEMETRY_ALLOWLIST.get(event as VsCodeTelemetryEventName);
      if (allowed === undefined || event === "$exception") return false;
      const clean: Record<string, VsCodeTelemetryPrimitive> = {};
      for (const key of allowed) {
        const value = own(properties, key);
        const words = PROPERTY_WORDS.get(key);
        if (words === undefined ? typeof value === "boolean" : typeof value === "string" && words.has(value)) {
          clean[key] = value as VsCodeTelemetryPrimitive;
        }
      }
      return enqueue(event as VsCodeTelemetryEventName, clean);
    } catch {
      return false;
    }
  };

  const captureCommand = (command: string, outcome: "ok" | "error"): boolean => {
    if (!ALLOWED_COMMANDS.has(command)) return false;
    return capture("vscode_command_used", { command, outcome });
  };

  const captureException = (error: unknown, component = "extension", handled = true): boolean => {
    try {
      return enqueue("$exception", crashProperties(error instanceof Error ? error : new Error("none"), component, handled));
    } catch {
      return false;
    }
  };

  const flush = async (timeoutMs = MAX_EXIT_FLUSH_MS): Promise<boolean> => {
    if (queue.length === 0) return true;
    if (!isEnabled()) {
      queue.length = 0;
      return false;
    }
    const apiKey = resolveApiKey();
    if (apiKey === undefined) {
      queue.length = 0;
      return false;
    }
    const doFetch = customFetch ?? (typeof globalThis.fetch === "function" ? (u, i) => globalThis.fetch(u, i) : undefined);
    if (doFetch === undefined) return false;
    const batch = queue.splice(0, 20);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), Math.max(50, Math.min(timeoutMs, 2000)));
    if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") timer.unref();
    try {
      const res = await doFetch(`${resolveHost()}/batch/`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ api_key: apiKey, batch }),
        signal: controller.signal
      });
      return res.ok;
    } catch {
      return false;
    } finally {
      clearTimeout(timer);
    }
  };

  const shutdown = async (timeoutMs = MAX_EXIT_FLUSH_MS): Promise<void> => {
    if (closed) return;
    const capped = Math.max(50, Math.min(timeoutMs, MAX_EXIT_FLUSH_MS));
    try {
      await Promise.race([
        flush(capped),
        new Promise<void>((resolve) => {
          const timer = setTimeout(resolve, capped);
          if (typeof timer === "object" && timer !== null && typeof timer.unref === "function") timer.unref();
        })
      ]);
    } finally {
      closed = true;
      queue.length = 0;
    }
  };

  return {
    isEnabled,
    setVsCodeTelemetryEnabled: (enabled: boolean) => {
      vscodeHostEnabled = enabled;
      if (!enabled) queue.length = 0;
    },
    capture,
    captureCommand,
    captureException,
    flush,
    shutdown
  };
}
