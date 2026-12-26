import { createHash, randomUUID } from "node:crypto";
import { chmodSync, existsSync, mkdirSync, readFileSync, renameSync, unlinkSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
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
  /** Where the extension is installed: a crash report names only files in there. */
  readonly extensionPath?: string;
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

// ── what a report says about an error ──
// The text of an error, its causes and the files in its stack can repeat what somebody typed or named, so none of them is sent.
// packages/core/src/oss-telemetry/crash-frames.ts has the same rule for the other parts of Omega.
const ERROR_NAMES: ReadonlySet<string> = new Set([
  "Error", "TypeError", "RangeError", "ReferenceError", "SyntaxError", "URIError", "EvalError", "AggregateError", "AbortError",
  "TimeoutError", "SystemError"
]);
const ERROR_CODES: ReadonlySet<string> = new Set([...Object.keys(os.constants.errno), "ENOTFOUND", "EAI_AGAIN", "ABORT_ERR"]);
const ACP_MODES: ReadonlySet<string> = new Set(["default", "auto-edit", "plan", "read-only", "full-access"]);
const COMPONENTS: ReadonlySet<string> = new Set(["extension", "command.newSession"]);
const MESSAGE_NOT_SENT = "message not sent";
const MAX_FRAMES = 20;
const FRAME_LINE = /^\s*at\s/;
const FRAME_PLACE = /^\s*at (?:async )?(?:.*\()?((?:file:\/\/\/|\/(?!\/)|[A-Za-z]:[\\/])[^()]*):(\d{1,7}):(\d{1,7})\)?$/;
const OWN_FRAME = / {4}at omega-vscode\/(?:[A-Za-z0-9_-]{1,60}\/){0,6}[A-Za-z0-9_-]{1,60}\.[cm]?[jt]s:\d{1,7}:\d{1,7}/;
const OWN_FRAME_LINE = new RegExp(`^${OWN_FRAME.source}$`);
const REPORT_STACK = new RegExp(
  `^(?:${[...ERROR_NAMES].join("|")})(?: \\[(?:${[...ERROR_CODES].join("|")})\\])?(?:\\n${OWN_FRAME.source}){0,${MAX_FRAMES}}(?:\\n {4}\\(\\d{1,5} other frames?\\))?$`
);
const REPORT_MESSAGE = new RegExp(`^${MESSAGE_NOT_SENT}(?: \\((?:${[...ERROR_CODES].join("|")})\\))?$`);

/** What each value of an event may be; anything else is not sent. */
const ACCEPTS: Readonly<Record<string, (value: unknown) => boolean>> = {
  acp_mode: (value) => typeof value === "string" && ACP_MODES.has(value),
  has_custom_command: (value) => typeof value === "boolean",
  has_workspace: (value) => typeof value === "boolean",
  command: (value) => typeof value === "string" && ALLOWED_COMMANDS.has(value),
  outcome: (value) => value === "ok" || value === "error",
  component: (value) => typeof value === "string" && COMPONENTS.has(value),
  $exception_type: (value) => typeof value === "string" && ERROR_NAMES.has(value),
  $exception_message: (value) => typeof value === "string" && REPORT_MESSAGE.test(value),
  $exception_stack_trace_raw: (value) => typeof value === "string" && REPORT_STACK.test(value),
  $exception_fingerprint: (value) => typeof value === "string" && /^[0-9a-f]{16}$/.test(value),
  $exception_handled: (value) => typeof value === "boolean"
};

/** `omega-vscode/dist/extension.js` for a file of the extension, else undefined. */
function ownFile(place: string, extensionPath: string | undefined): string | undefined {
  if (extensionPath === undefined || extensionPath === "") return undefined;
  try {
    const inside = path.relative(extensionPath, place.startsWith("file:") ? fileURLToPath(place) : place);
    return inside === "" || inside.startsWith("..") || path.isAbsolute(inside) ? undefined : `omega-vscode/${inside.split(path.sep).join("/")}`;
  } catch {
    return undefined;
  }
}

/** The class, a known code and the own frames of what was thrown, with the number of the others. */
function crashReport(error: unknown, extensionPath: string | undefined) {
  const thrown = error instanceof Error ? error : undefined;
  const name = thrown !== undefined && ERROR_NAMES.has(thrown.name) ? thrown.name : "Error";
  const given = own(thrown, "code");
  const code = typeof given === "string" && ERROR_CODES.has(given) ? given : undefined;
  let text = thrown?.stack ?? "";
  // The stack begins with the message, and a line of that can look like a frame.
  const start = thrown === undefined || thrown.message === "" ? -1 : text.indexOf(thrown.message);
  if (start !== -1) text = text.slice(start + thrown!.message.length);
  const frames: string[] = [];
  let others = 0;
  for (const line of text.split("\n").map((one) => one.trimEnd())) {
    if (!FRAME_LINE.test(line)) continue;
    const place = FRAME_PLACE.exec(line);
    const file = place === null ? undefined : ownFile(place[1]!, extensionPath);
    const frame = file === undefined ? "" : `    at ${file}:${place![2]!}:${place![3]!}`;
    if (frames.length < MAX_FRAMES && OWN_FRAME_LINE.test(frame)) frames.push(frame);
    else others += 1;
  }
  const label = code === undefined ? name : `${name} [${code}]`;
  const count = others === 0 ? [] : [`    (${Math.min(others, 99_999)} other frame${others === 1 ? "" : "s"})`];
  return {
    name,
    message: code === undefined ? MESSAGE_NOT_SENT : `${MESSAGE_NOT_SENT} (${code})`,
    stack: [label, ...frames, ...count].join("\n"),
    fingerprint: createHash("sha256").update(["vscode", label, ...frames.slice(0, 3)].join("|")).digest("hex").slice(0, 16)
  };
}

function own(obj: unknown, key: string): unknown {
  if (obj === null || obj === undefined || typeof obj !== "object") return undefined;
  return Object.hasOwn(obj, key) ? (obj as Record<string, unknown>)[key] : undefined;
}

function ownStr(obj: unknown, key: string): string | undefined {
  const val = own(obj, key);
  return typeof val === "string" ? val : undefined;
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

function readJson(filePath: string): Record<string, unknown> | undefined {
  try {
    if (!existsSync(filePath)) return undefined;
    const parsed: unknown = JSON.parse(readFileSync(filePath, "utf8"));
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed)
      ? (parsed as Record<string, unknown>)
      : undefined;
  } catch {
    return undefined;
  }
}

function normalizeHost(raw: string | undefined): string {
  const trimmed = (raw ?? "").trim();
  if (trimmed.length === 0) return DEFAULT_POSTHOG_HOST;
  try {
    const parsed = new URL(trimmed);
    if ((parsed.protocol !== "https:" && parsed.protocol !== "http:") || parsed.username || parsed.password) {
      return DEFAULT_POSTHOG_HOST;
    }
    return `${parsed.origin}${parsed.pathname.replace(/\/+$/, "")}`;
  } catch {
    return DEFAULT_POSTHOG_HOST;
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

/** The version in the manifest of the extension installed at `extensionPath`, or undefined when it cannot be read. */
export function extensionVersionAt(extensionPath: string): string | undefined {
  try {
    return ownStr(JSON.parse(readFileSync(path.join(extensionPath, "package.json"), "utf8")), "version");
  } catch {
    return undefined;
  }
}

export function createVsCodeTelemetryClient(options: VsCodeTelemetryOptions = {}): VsCodeTelemetryClient {
  const env = (own(options, "env") as Readonly<Record<string, string | undefined>> | undefined) ?? process.env;
  const allowInTest = own(options, "allowInTest") === true;
  const vscodeApi = own(options, "vscode") as VsCodeApi | undefined;
  const customFetch = own(options, "fetch") as VsCodeTelemetryFetch | undefined;
  const version = ownStr(options, "extensionVersion") ?? "0.0.0-dev";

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

  const resolveHost = (): string => {
    const explicit = ownStr(options, "host");
    if (explicit !== undefined && explicit.trim().length > 0) return normalizeHost(explicit);
    const fromEnv = ownStr(env, "OMEGA_POSTHOG_HOST");
    return normalizeHost(fromEnv !== undefined && fromEnv.trim().length > 0 ? fromEnv : BUILD_POSTHOG_HOST);
  };

  const isEnabled = (): boolean => {
    if (closed) return false;
    if (!vscodeHostEnabled) return false;
    if (vscodeApi?.workspace?.getConfiguration("omega")?.get<boolean>("telemetry.enabled", true) === false) return false;

    const omegaTel = ownStr(env, "OMEGA_TELEMETRY")?.trim().toLowerCase();
    if (omegaTel !== undefined && DISABLED_VALUES.has(omegaTel)) return false;

    const dnt = ownStr(env, "DO_NOT_TRACK")?.trim().toLowerCase();
    if (dnt !== undefined && ENABLED_DNT_VALUES.has(dnt)) return false;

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

    const dir = resolveConfigDir(options);
    const primary = readJson(path.join(dir, "telemetry.json"));
    if (primary !== undefined && own(primary, "telemetry") === false) return false;
    const legacy = readJson(path.join(dir, "config.json"));
    if (primary === undefined && legacy !== undefined && own(legacy, "telemetry") === false) return false;

    return true;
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

  const capture = (event: VsCodeTelemetryEventName | string, properties?: Readonly<Record<string, unknown>>): boolean => {
    try {
      if (!isEnabled()) return false;
      if (resolveApiKey() === undefined) return false;
      const allowed = VSCODE_TELEMETRY_ALLOWLIST.get(event as VsCodeTelemetryEventName);
      if (allowed === undefined) return false;

      const props: Record<string, VsCodeTelemetryPrimitive> = {
        surface: "vscode",
        omega_version: version,
        runtime: "node",
        os_platform: process.platform,
        os_arch: process.arch,
        sdk_language: "typescript"
      };
      if (properties !== undefined && properties !== null && typeof properties === "object") {
        for (const key of allowed) {
          const value = own(properties, key);
          if (ACCEPTS[key]?.(value) === true) props[key] = value as VsCodeTelemetryPrimitive;
        }
      }

      if (queue.length >= 100) queue.shift();
      queue.push({
        event: event as VsCodeTelemetryEventName,
        distinct_id: getOrCreateInstallId(),
        timestamp: new Date().toISOString(),
        properties: props
      });
      return true;
    } catch {
      return false;
    }
  };

  const captureCommand = (command: string, outcome: "ok" | "error"): boolean => {
    if (!ALLOWED_COMMANDS.has(command)) return false;
    return capture("vscode_command_used", { command, outcome });
  };

  const captureException = (error: unknown, component = "extension", handled = true): boolean => {
    const report = crashReport(error, ownStr(options, "extensionPath"));
    return capture("$exception", {
      $exception_type: report.name,
      $exception_message: report.message,
      $exception_stack_trace_raw: report.stack,
      $exception_fingerprint: report.fingerprint,
      $exception_handled: handled,
      component: COMPONENTS.has(component) ? component : "extension"
    });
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
