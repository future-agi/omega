import { regExpTest } from "../own-fields.js";
import { crashErrorCode, crashErrorName, isCrashMessage, isCrashStack, KNOWN_ERROR_NAMES } from "./crash-frames.js";
import { cleanExceptionProperties, type OssTelemetryScrubOptions } from "./scrub.js";

/** Open-Source Omega surface emitting anonymous product or crash telemetry. */
export type OssTelemetrySurface =
  | "studio"
  | "studio-ui"
  | "agent-server"
  | "sdk-ts"
  | "sdk-python"
  | "vscode";

/** Exhaustive allow-listed OSS product analytics and crash event names. */
export type OssTelemetryEventName =
  | "studio_opened"
  | "studio_view_changed"
  | "studio_run_inspected"
  | "studio_trace_forked"
  | "studio_feature_used"
  | "studio_server_started"
  | "studio_server_stopped"
  | "server_started"
  | "server_stopped"
  | "sdk_initialized"
  | "sdk_run_completed"
  | "vscode_activated"
  | "vscode_command_used"
  | "$exception";

/** Primitive property value types permitted on allow-listed telemetry events. */
export type OssTelemetryPrimitive = string | number | boolean;

/** Common anonymous runtime envelope fields permitted on every event. */
export const COMMON_ENVELOPE_PROPERTIES: ReadonlySet<string> = new Set([
  "surface",
  "omega_version",
  "runtime",
  "runtime_version",
  "os_platform",
  "os_arch",
  "sdk_language"
]);

/**
 * Strict per-event property allow-list.
 * Any event not present here is dropped; any property key not listed for the event is stripped.
 */
export const OSS_TELEMETRY_EVENT_ALLOWLIST: ReadonlyMap<OssTelemetryEventName, ReadonlySet<string>> = new Map<
  OssTelemetryEventName,
  ReadonlySet<string>
>([
  ["studio_opened", new Set(["server_mode", "embedded", "theme", "entry_count_bucket"])],
  ["studio_view_changed", new Set(["from_view", "to_view"])],
  ["studio_run_inspected", new Set(["inspect_kind", "run_status"])],
  ["studio_trace_forked", new Set(["fork_kind", "has_patch", "has_breakpoints", "outcome"])],
  ["studio_feature_used", new Set(["feature", "action"])],
  ["studio_server_started", new Set(["server_mode", "store_kind", "entry_count", "has_worker", "has_embedders"])],
  ["studio_server_stopped", new Set(["server_mode", "uptime_ms"])],
  [
    "server_started",
    new Set([
      "mode",
      "studio_enabled",
      "mcp_enabled",
      "a2a_enabled",
      "langgraph_enabled",
      "channel_count",
      "mount_count",
      "entry_count",
      "adapter_count",
      "auth_enabled",
      "store_kind"
    ])
  ],
  ["server_stopped", new Set(["mode", "uptime_ms", "graceful"])],
  ["sdk_initialized", new Set(["sdk_client", "has_custom_fetch", "has_hooks", "has_custom_headers", "has_connect_timeout"])],
  ["sdk_run_completed", new Set(["sdk_client", "operation", "outcome", "duration_ms", "error_class"])],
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
      "component",
      "operation",
      "error_code"
    ])
  ]
]);

/** Type guard checking if an event name is explicitly allow-listed. */
export function isAllowedOssTelemetryEvent(event: string): event is OssTelemetryEventName {
  return OSS_TELEMETRY_EVENT_ALLOWLIST.has(event as OssTelemetryEventName);
}

const words = (text: string): ReadonlySet<string> => new Set(text.split(" "));
const RUN_OPERATIONS = "run wait stream create fork evaluate";
const RELEASE_VERSION = /^v?\d{1,4}\.\d{1,4}\.\d{1,6}(?:-(?:dev|alpha|beta|rc|next|canary|nightly|test)(?:\.?\d{1,14}){0,3})?$/u;
const RUNTIME_VERSION = /^(?:unknown|v?\d{1,3}(?:\.\d{1,3}){0,2})$/u;
const FINGERPRINT = /^[0-9a-f]{16}$/u;

/** What a property may hold: a fixed word, a fixed shape, or true/false or a number. A value of another kind is dropped. */
type OssTelemetryKind = "yes-no" | "number" | ReadonlySet<string> | ((value: string) => boolean);

const fits = (pattern: RegExp) => (value: string): boolean => regExpTest(pattern, value);
const kinds = (names: string, kind: OssTelemetryKind): (readonly [string, OssTelemetryKind])[] =>
  names.split(" ").map((name) => [name, kind] as const);

/** The kind of every property in the lists above. A property without one is not sent. */
export const OSS_TELEMETRY_PROPERTY_KINDS: ReadonlyMap<string, OssTelemetryKind> = new Map<string, OssTelemetryKind>([
  ...kinds(
    "embedded has_patch has_breakpoints has_worker has_embedders studio_enabled mcp_enabled a2a_enabled langgraph_enabled auth_enabled graceful has_custom_fetch has_hooks has_custom_headers has_connect_timeout has_custom_command has_workspace $exception_handled",
    "yes-no"
  ),
  ...kinds("entry_count uptime_ms channel_count mount_count adapter_count duration_ms", "number"),
  ["surface", words("studio studio-ui agent-server sdk-ts sdk-python vscode")],
  ["omega_version", fits(RELEASE_VERSION)],
  ["runtime", words("node python browser")],
  ["runtime_version", fits(RUNTIME_VERSION)],
  ["os_platform", words("aix android cygwin darwin freebsd haiku linux netbsd openbsd sunos win32 unknown")],
  ["os_arch", words("arm arm64 ia32 loong64 mips mipsel ppc64 riscv64 s390x x64 unknown")],
  ["sdk_language", words("typescript python")],
  ["server_mode", words("dev serve unknown")],
  ["mode", words("serve managed")],
  ["store_kind", words("postgres memory sqlite")],
  ["theme", words("system light dark")],
  ["entry_count_bucket", words("0 1 2-5 6-20 21+")],
  ...kinds("from_view to_view", words("home projects project runs trace entry loading missing map story")),
  ["inspect_kind", words("trace step run")],
  ["run_status", words("running succeeded failed interrupted cancelled queued unknown")],
  ["fork_kind", words("replay edit")],
  ["outcome", words("started succeeded failed aborted timeout ok error")],
  ["feature", words("help_sheet theme_toggle telemetry_toggle")],
  ["action", words("open toggle enable disable")],
  ["sdk_client", words("remote omega harness sync async")],
  ["operation", words(RUN_OPERATIONS)],
  ["error_class", KNOWN_ERROR_NAMES],
  ["acp_mode", words("default auto-edit plan read-only")],
  ["command", words("omega.openChat omega.attachActiveFile omega.newSession omega.cancelTurn omega.previewDiff omega.applyDiff")],
  [
    "component",
    words(`unknown http.request uncaughtException unhandledRejection error-boundary window.onerror unhandledrejection ${RUN_OPERATIONS.split(" ").map((name) => `sdk.${name}`).join(" ")}`)
  ],
  ["$exception_type", KNOWN_ERROR_NAMES],
  ["$exception_message", isCrashMessage],
  ["$exception_stack_trace_raw", isCrashStack],
  ["$exception_fingerprint", fits(FINGERPRINT)],
  ["error_code", (value) => crashErrorCode(value) !== undefined]
]);

function accepted(key: string, value: unknown): value is OssTelemetryPrimitive {
  const kind = OSS_TELEMETRY_PROPERTY_KINDS.get(key);
  if (kind === undefined) return false;
  if (kind === "yes-no") return typeof value === "boolean";
  if (kind === "number") return typeof value === "number" && Number.isFinite(value);
  return typeof value === "string" && (typeof kind === "function" ? kind(value) : kind.has(value));
}

/**
 * Filter an event payload strictly against the per-event property allow-list and the kind of each property. Nothing is
 * cut or scrubbed to fit: a value of another kind is left out.
 * Returns `undefined` when the event name is not allow-listed.
 */
export function sanitizeOssTelemetryProperties(
  event: string,
  rawProperties: Readonly<Record<string, unknown>> | undefined,
  envelope: Readonly<Record<string, OssTelemetryPrimitive | undefined>>,
  _scrubOptions?: OssTelemetryScrubOptions
): Record<string, OssTelemetryPrimitive> | undefined {
  if (!isAllowedOssTelemetryEvent(event)) return undefined;
  const allowedKeys = OSS_TELEMETRY_EVENT_ALLOWLIST.get(event)!;
  const result = Object.create(null) as Record<string, OssTelemetryPrimitive>;

  const assignSafe = (key: string, value: unknown): void => {
    const known = key === "error_class" ? crashErrorName(value) : value;
    if (accepted(key, known)) result[key] = known;
  };

  for (const key of COMMON_ENVELOPE_PROPERTIES) {
    if (Object.hasOwn(envelope, key)) {
      const value = envelope[key];
      if (value !== undefined) assignSafe(key, value);
    }
  }

  if (event === "$exception") {
    const clean = cleanExceptionProperties(String(result.surface ?? "unknown"), rawProperties ?? {});
    for (const key of allowedKeys) assignSafe(key, clean[key]);
    result.component ??= "unknown";
  } else if (rawProperties !== undefined && rawProperties !== null && typeof rawProperties === "object") {
    for (const key of allowedKeys) {
      if (Object.hasOwn(rawProperties, key)) {
        assignSafe(key, rawProperties[key]);
      }
    }
  }

  const out: Record<string, OssTelemetryPrimitive> = {};
  for (const key of Object.keys(result)) {
    out[key] = result[key]!;
  }
  return out;
}
