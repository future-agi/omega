/**
 * System-wide and enterprise managed settings layer for Omega CLI & TUI.
 *
 * Precedence: Managed settings > Project settings > User settings > Defaults.
 * Users and project repositories CANNOT override or weaken managed policy keys.
 *
 * Lookup order:
 *   1. OS system managed location (always checked first, cannot be disabled by env):
 *      - Linux:   `/etc/omega/managed-settings.json`
 *      - macOS:   `/Library/Application Support/Omega/managed-settings.json`
 *      - Windows: `%ProgramData%\Omega\managed-settings.json`
 *   2. Additive admin / MDM overlays (`OMEGA_MANAGED_SETTINGS_PATH`, `OMEGA_MANAGED_POLICY_CACHE_PATH`):
 *      On POSIX, only honored when the target file is root-owned (`uid === 0`) and not
 *      group- or world-writable (`mode & 0o022 === 0`). Additive overlays can only
 *      tighten an active system policy, never disable or weaken it.
 *
 * Fail-closed guarantee:
 *   If a system managed settings file exists but is unreadable, oversized, malformed JSON,
 *   not a JSON object, or an administrator put a folder or a pipe in its place, Omega sets `failClosed: true` with restrictive lockdown defaults
 *   so an admin policy file cannot silently fail open.
 */
import { closeSync, constants, existsSync, fstatSync, lstatSync, openSync, readFileSync, realpathSync, statSync, type Stats } from "node:fs";
import { homedir } from "node:os";
import { expandHomeInPath, expandHomeSlashed, ownUserHome } from "./home-signs.js";
import path from "node:path";
import type { SandboxNetworkPolicy, SandboxShellConfinementMode, CommandsForRules } from "@omega/core";
import { canonicalizeModelAlias, modelAliasNames } from "../connect/model-aliases.js";
import { vendorAtAddress, VENDOR_PROFILES } from "../connect/vendor-metadata.js";
import { ownField, regExpReplace, regExpTest } from "../own-fields.js"; import { lookupSpelling } from "@omega/core"; import { placeElsewhere } from "./other-computer.js";
import type { ChatMcpServerConfig } from "./config.js";
import type { ChatPermissionMode } from "./operator-state.js";
import { chatProviderCatalogEntryForBackend } from "./provider-catalog-data.js";

export const MANAGED_SETTINGS_PROTOCOL = "omega-managed-settings/v1";
export const MANAGED_SETTINGS_ENV_VAR = "OMEGA_MANAGED_SETTINGS_PATH";
const MAX_MANAGED_SETTINGS_BYTES = 512 * 1024;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

/** In-process test seam for simulating the OS system managed-settings path without root. Never env-driven. */
let managedSettingsSystemPathTestOverride: string | undefined, administratorUid = 0;

export function setManagedSettingsSystemPathForTests(filePath: string | undefined, uid = 0): void {
  administratorUid = uid;
  managedSettingsSystemPathTestOverride = filePath !== undefined ? path.resolve(filePath) : undefined;
}

export type ManagedLoginMethod =
  "api-key" | "oauth-browser" | "oauth-device" | "gateway" | "custom";

export interface ManagedToolPolicy {
  /** What a refusal by these rules adds: the values in the file that Omega does not know. */
  readonly unknownValues?: readonly string[];
  readonly allow?: readonly string[];
  readonly deny?: readonly string[];
  readonly ask?: readonly string[];
}

export interface ManagedMcpPolicy {
  /** What a refusal by these rules adds: the values in the file that Omega does not know. */
  readonly unknownValues?: readonly string[];
  readonly allowlist?: readonly string[];
  readonly denylist?: readonly string[];
  readonly allowedTransports?: readonly ("stdio" | "http" | "sse")[];
  readonly allowManagedOnly?: boolean;
  /** Pin MCP tool/prompt surfaces and refuse discovery when the HMAC ledger is unavailable. */
  readonly pinSurface?: boolean;
  readonly servers?: readonly ChatMcpServerConfig[];
}

export interface ManagedAuthPolicy {
  /** What a refusal by these rules adds: the values in the file that Omega does not know. */
  readonly unknownValues?: readonly string[];
  readonly forceLoginMethod?: ManagedLoginMethod;
  readonly allowedLoginMethods?: readonly ManagedLoginMethod[];
  readonly forceOrgId?: string;
  readonly allowedOrgIds?: readonly string[];
  readonly allowedProviders?: readonly string[];
}

export interface ManagedModelPolicy {
  /** What a refusal by these rules adds: the values in the file that Omega does not know. */
  readonly unknownValues?: readonly string[];
  readonly allowlist?: readonly string[];
  readonly denylist?: readonly string[];
  readonly defaultModel?: string;
}

export interface ManagedModePolicy {
  /** What a refusal by these rules adds: the values in the file that Omega does not know. */
  readonly unknownValues?: readonly string[];
  readonly disableBypassMode?: boolean;
  readonly disableFullAccessMode?: boolean;
  readonly disableAutoMode?: boolean;
  readonly disableAutoEditMode?: boolean;
  readonly allowedModes?: readonly ChatPermissionMode[];
  readonly defaultMode?: ChatPermissionMode;
  readonly defaultProfile?: string;
}

export interface ManagedSandboxPolicy {
  readonly confineShell?: SandboxShellConfinementMode;
  /** Force installed plugin stdio servers through LocalSandbox, including manifest opt-outs. */
  readonly confineMcp?: boolean;
  readonly network?: SandboxNetworkPolicy;
  readonly egressAllowlist?: readonly string[];
}

export interface ManagedTelemetryPolicy {
  readonly enabled?: boolean;
  readonly posthogHost?: string;
}

export interface ManagedPermissionProfileSpec {
  readonly description?: string;
  readonly mode: ChatPermissionMode;
  readonly sandboxNetwork?: SandboxNetworkPolicy;
  readonly egressAllowlist?: readonly string[];
  readonly tools?: ManagedToolPolicy;
}

export interface ManagedSettings {
  readonly allowManagedHooksOnly?: boolean;
  readonly disableHooks?: boolean;
  readonly hooks?: Record<string, unknown>;
  readonly tools?: ManagedToolPolicy;
  readonly mcp?: ManagedMcpPolicy;
  readonly auth?: ManagedAuthPolicy;
  readonly models?: ManagedModelPolicy;
  readonly modes?: ManagedModePolicy;
  readonly sandbox?: ManagedSandboxPolicy;
  readonly telemetry?: ManagedTelemetryPolicy;
  readonly defaultPermissionProfile?: string;
  readonly permissionProfiles?: Readonly<Record<string, ManagedPermissionProfileSpec>>;
}

/** One file of the managed settings, as it was written and as it was read. */
export interface ManagedSettingsSource {
  readonly file: string;
  readonly written: Record<string, unknown>;
  readonly settings: ManagedSettings;
  readonly errors: readonly string[];
}

export interface LoadedManagedSettings {
  readonly active: boolean;
  readonly failClosed?: boolean;
  readonly sourcePath?: string;
  readonly settings: ManagedSettings;
  readonly errors: readonly string[];
  /** The files that were read, for managed-settings-check.ts. */
  readonly sources?: readonly ManagedSettingsSource[];
}

const FAIL_CLOSED_MANAGED_SETTINGS: ManagedSettings = Object.freeze({
  disableHooks: true,
  allowManagedHooksOnly: true,
  tools: { deny: ["*"] },
  mcp: { allowManagedOnly: true },
  modes: {
    disableBypassMode: true,
    disableFullAccessMode: true,
    disableAutoMode: true,
    disableAutoEditMode: true,
    allowedModes: ["plan"] as readonly ChatPermissionMode[],
  },
  models: { denylist: ["*"] },
  telemetry: { enabled: false },
  sandbox: {
    confineShell: "required" as const,
    network: "none" as const,
  },
});

/**
 * Hooks under the name of their event. A list whose entries name it is brought into that form. Anything else stays in as a name that no event has, so
 * that whoever reads the hooks says it (lifecycle-hooks.ts): a guard that is not understood must not be missing without a word.
 */
function hooksByEventName(raw: unknown): Record<string, unknown> {
  if (isPlainObject(raw)) return raw;
  const entries: readonly unknown[] = Array.isArray(raw) ? raw : [raw];
  const hooks: Record<string, unknown[]> = {};
  for (const entry of entries) {
    const event = isPlainObject(entry) ? ownField(entry, "event") : undefined;
    const isHook = isPlainObject(entry) && typeof event === "string";
    const name = isHook ? event : (JSON.stringify(entry) ?? "nothing").slice(0, 80);
    const list = ownField(hooks, name) ?? [];
    hooks[name] = list;
    if (isHook) list.push(Object.fromEntries(Object.entries(entry).filter(([key]) => key !== "event")));
  }
  return hooks;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function readString(obj: Record<string, unknown>, key: string): string | undefined {
  const v = ownField(obj, key);
  return typeof v === "string" && v.trim().length > 0 ? v.trim() : undefined;
}

function readBool(obj: Record<string, unknown>, key: string): boolean | undefined {
  const v = ownField(obj, key);
  return typeof v === "boolean" ? v : undefined;
}

function readStringArray(obj: Record<string, unknown>, key: string): readonly string[] | undefined {
  const v = ownField(obj, key);
  if (!Array.isArray(v)) return undefined;
  const out: string[] = [];
  for (const item of v) {
    if (typeof item === "string" && item.trim().length > 0) {
      out.push(item.trim());
    }
  }
  return out;
}

/** Normalize user-friendly network policy aliases (`off` -> `none`, `allowlist` -> `egress`). */
export function normalizeSandboxNetworkPolicy(
  raw: string | undefined,
): SandboxNetworkPolicy | undefined {
  if (raw === undefined) return undefined;
  const lower = raw.trim().toLowerCase();
  if (lower === "none" || lower === "off") return "none";
  if (lower === "egress" || lower === "allowlist") return "egress";
  if (lower === "full") return "full";
  return undefined;
}

function normalizePermissionMode(raw: unknown): ChatPermissionMode | undefined {
  if (raw === "default" || raw === "auto-edit" || raw === "plan" || raw === "full-access") {
    return raw;
  }
  return undefined;
}

export function normalizeManagedLoginMethod(raw: unknown): ManagedLoginMethod | undefined {
  if (
    raw === "api-key" ||
    raw === "oauth-browser" ||
    raw === "oauth-device" ||
    raw === "gateway" ||
    raw === "custom"
  ) {
    return raw;
  }
  return undefined;
}

function normalizeToolPolicy(raw: unknown): ManagedToolPolicy | undefined {
  if (!isPlainObject(raw)) return undefined;
  const allow = readStringArray(raw, "allow");
  const deny = readStringArray(raw, "deny");
  const ask = readStringArray(raw, "ask");
  if (allow === undefined && deny === undefined && ask === undefined) return undefined;
  return {
    ...(allow !== undefined ? { allow } : {}),
    ...(deny !== undefined ? { deny } : {}),
    ...(ask !== undefined ? { ask } : {}),
  };
}

/** What is said at the start, and in `omega doctor`, of rules in `where` that cannot be read to their end. */
function unreadToolRules(tools: ManagedToolPolicy | undefined, where: string): readonly string[] {
  const calls = (tools: readonly string[]): string => tools.length === 0 ? "the calls that match it as it is written, and no others" : `all of ${tools.join(", ")}`;
  return [
    ...unreadRules(tools?.deny, `${where}.deny`, (of) => `Until it is corrected, it refuses ${calls(of)}.`),
    ...unreadRules(tools?.ask, `${where}.ask`, (of) => `Until it is corrected, it asks before ${calls(of)}.`),
    ...unreadRules(tools?.allow, `${where}.allow`, (of) => of.length === 0 ? `Until it is corrected, it allows ${calls(of)}.` : "It allows nothing."),
  ];
}

/**
 * Simple, linear-time glob matching supporting `*` wildcards (case-insensitive unless `matchCase`).
 * Never constructs dynamic RegExp from policy input.
 */
export function matchesPolicyPattern(pattern: string, value: string, options?: { readonly matchCase: boolean }): boolean {
  const p = options?.matchCase === true ? pattern.trim() : pattern.trim().toLowerCase();
  const v = options?.matchCase === true ? value.trim() : value.trim().toLowerCase();
  if (p === "*") return true;
  if (!p.includes("*")) return p === v;
  const parts = p.split("*");
  let cursor = 0;
  for (let i = 0; i < parts.length; i += 1) {
    const part = parts[i]!;
    if (part.length === 0) continue;
    if (i === 0) {
      if (!v.startsWith(part)) return false;
      cursor = part.length;
    } else if (i === parts.length - 1) {
      if (!v.endsWith(part) || v.length - part.length < cursor) return false;
      cursor = v.length;
    } else {
      const idx = v.indexOf(part, cursor);
      if (idx < 0) return false;
      cursor = idx + part.length;
    }
  }
  return true;
}

/** Canonical OS system managed settings path (never overridden by environment variables). */
export function systemManagedSettingsPath(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): string {
  if (managedSettingsSystemPathTestOverride !== undefined) {
    return managedSettingsSystemPathTestOverride;
  }
  if (platform === "darwin") {
    return "/Library/Application Support/Omega/managed-settings.json";
  }
  if (platform === "win32") {
    const programData = ownField(env, "ProgramData")?.trim() || "C:\\ProgramData";
    return path.join(programData, "Omega", "managed-settings.json");
  }
  return "/etc/omega/managed-settings.json";
}

/** Candidate managed settings paths for the current OS & environment. System path always comes first. */
export function managedSettingsCandidatePaths(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): readonly string[] {
  const candidates: string[] = [systemManagedSettingsPath(env, platform)];
  const explicit = ownField(env, "OMEGA_MANAGED_SETTINGS_PATH")?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    const resolved = path.resolve(explicit);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  }
  const cachePath = ownField(env, "OMEGA_MANAGED_POLICY_CACHE_PATH")?.trim();
  if (cachePath !== undefined && cachePath.length > 0) {
    const resolved = path.resolve(cachePath);
    if (!candidates.includes(resolved)) candidates.push(resolved);
  }
  return candidates;
}

/**
 * The state of the files {@link loadManagedSettings} reads, without reading them. The same text means that no file was
 * written, put in place, taken away or given to somebody else in between.
 */
export function managedSettingsStamp(env: NodeJS.ProcessEnv = process.env): string {
  return managedSettingsCandidatePaths(env)
    .flatMap((filePath) =>
      [lstatSync, statSync].map((look) => {
        try {
          const at = look(filePath, { bigint: true, throwIfNoEntry: false }); // most computers have no such file, and an error costs more than the look
          if (at === undefined) return `${filePath}:ENOENT`;
          return [filePath, at.dev, at.ino, at.size, at.mtimeNs, at.ctimeNs, at.uid, at.mode].join(":");
        } catch (error) {
          return `${filePath}:${String((error as { readonly code?: unknown }).code)}`;
        }
      }),
    )
    .join("\n");
}

function stripForbiddenKeys(raw: string): unknown {
  return parseJsonText(raw, (key, value) => (FORBIDDEN_KEYS.has(key) ? undefined : value));
}

export function parseManagedSettingsObject(file: unknown): {
  /** The file's object with the values that count, see {@link readManagedValues}. */
  readonly written: Record<string, unknown>;
  readonly settings: ManagedSettings;
  readonly errors: readonly string[];
} {
  if (!isPlainObject(file)) {
    return { written: {}, settings: {}, errors: ["Managed settings root must be a JSON object."] };
  }
  const { values: raw, findings } = readManagedValues(file), errors = [...findings];
  const allowManagedHooksOnly = readBool(raw, "allowManagedHooksOnly");
  const disableHooks = readBool(raw, "disableHooks");
  const defaultPermissionProfile = readString(raw, "defaultPermissionProfile");
  const rawHooks = ownField(raw, "hooks");
  const hooks = rawHooks === undefined ? undefined : hooksByEventName(rawHooks);

  const tools = normalizeToolPolicy(ownField(raw, "tools"));
  errors.push(...unreadToolRules(tools, "tools"));

  let mcp: ManagedMcpPolicy | undefined;
  const rawMcp = ownField(raw, "mcp");
  if (isPlainObject(rawMcp)) {
    const allowlist = readStringArray(rawMcp, "allowlist");
    const denylist = readStringArray(rawMcp, "denylist");
    const rawTransports = readStringArray(rawMcp, "allowedTransports");
    const allowedTransports = rawTransports?.filter(
      (t): t is "stdio" | "http" | "sse" => t === "stdio" || t === "http" || t === "sse",
    );
    const allowManagedOnly = readBool(rawMcp, "allowManagedOnly");
    const pinSurface = readBool(rawMcp, "pinSurface");
    const rawServers = ownField(rawMcp, "servers");
    const servers = Array.isArray(rawServers)
      ? (rawServers.filter((s) => isPlainObject(s)) as unknown as ChatMcpServerConfig[])
      : undefined;
    mcp = {
      ...(allowlist !== undefined ? { allowlist } : {}),
      ...(denylist !== undefined ? { denylist } : {}),
      ...(allowedTransports !== undefined ? { allowedTransports } : {}),
      ...(allowManagedOnly !== undefined ? { allowManagedOnly } : {}),
      ...(pinSurface !== undefined ? { pinSurface } : {}),
      ...(servers !== undefined ? { servers } : {}),
    };
  }

  let auth: ManagedAuthPolicy | undefined;
  const rawAuth = ownField(raw, "auth");
  if (isPlainObject(rawAuth)) {
    const forceLoginMethod = normalizeManagedLoginMethod(ownField(rawAuth, "forceLoginMethod"));
    const rawMethods =
      readStringArray(rawAuth, "allowedLoginMethods") ?? readStringArray(rawAuth, "allowedMethods");
    const allowedLoginMethods = rawMethods
      ?.map((m) => normalizeManagedLoginMethod(m))
      .filter((m): m is ManagedLoginMethod => m !== undefined);
    const forceOrgId = readString(rawAuth, "forceOrgId");
    const allowedOrgIds =
      readStringArray(rawAuth, "allowedOrgIds") ?? readStringArray(rawAuth, "allowedOrgs");
    const allowedProviders = readStringArray(rawAuth, "allowedProviders");
    auth = {
      ...(forceLoginMethod !== undefined ? { forceLoginMethod } : {}),
      ...(allowedLoginMethods !== undefined ? { allowedLoginMethods } : {}),
      ...(forceOrgId !== undefined ? { forceOrgId } : {}),
      ...(allowedOrgIds !== undefined ? { allowedOrgIds } : {}),
      ...(allowedProviders !== undefined ? { allowedProviders } : {}),
    };
  }

  let models: ManagedModelPolicy | undefined;
  const rawModels = ownField(raw, "models");
  if (isPlainObject(rawModels)) {
    const allowlist = readStringArray(rawModels, "allowlist");
    const denylist = readStringArray(rawModels, "denylist");
    const defaultModel = readString(rawModels, "defaultModel");
    models = {
      ...(allowlist !== undefined ? { allowlist } : {}),
      ...(denylist !== undefined ? { denylist } : {}),
      ...(defaultModel !== undefined ? { defaultModel } : {}),
    };
  }

  let modes: ManagedModePolicy | undefined;
  const rawModes = ownField(raw, "modes");
  if (isPlainObject(rawModes)) {
    const disableBypassMode = readBool(rawModes, "disableBypassMode");
    const disableFullAccessMode = readBool(rawModes, "disableFullAccessMode");
    const disableAutoMode = readBool(rawModes, "disableAutoMode");
    const disableAutoEditMode = readBool(rawModes, "disableAutoEditMode");
    const rawAllowed = readStringArray(rawModes, "allowedModes");
    const allowedModes = rawAllowed
      ?.map((m) => normalizePermissionMode(m))
      .filter((m): m is ChatPermissionMode => m !== undefined);
    const defaultMode = normalizePermissionMode(ownField(rawModes, "defaultMode"));
    const defaultProfile = readString(rawModes, "defaultProfile");
    modes = {
      ...(disableBypassMode !== undefined ? { disableBypassMode } : {}),
      ...(disableFullAccessMode !== undefined ? { disableFullAccessMode } : {}),
      ...(disableAutoMode !== undefined ? { disableAutoMode } : {}),
      ...(disableAutoEditMode !== undefined ? { disableAutoEditMode } : {}),
      ...(allowedModes !== undefined ? { allowedModes } : {}),
      ...(defaultMode !== undefined ? { defaultMode } : {}),
      ...(defaultProfile !== undefined ? { defaultProfile } : {}),
    };
  }

  let sandbox: ManagedSandboxPolicy | undefined;
  const rawSandbox = ownField(raw, "sandbox");
  if (isPlainObject(rawSandbox)) {
    const rawConfine = readString(rawSandbox, "confineShell");
    const confineShell: SandboxShellConfinementMode | undefined =
      rawConfine === "auto" || rawConfine === "required" || rawConfine === "off"
        ? rawConfine
        : undefined;
    const confineMcp = readBool(rawSandbox, "confineMcp");
    const egressAllowlist = readStringArray(rawSandbox, "egressAllowlist");
    const network = normalizeSandboxNetworkPolicy(readString(rawSandbox, "network"));
    sandbox = {
      ...(confineShell !== undefined ? { confineShell } : {}),
      ...(confineMcp !== undefined ? { confineMcp } : {}),
      ...(network !== undefined ? { network } : {}),
      ...(egressAllowlist !== undefined ? { egressAllowlist } : {}),
    };
  }

  let telemetry: ManagedTelemetryPolicy | undefined;
  const rawTelemetry = ownField(raw, "telemetry");
  if (isPlainObject(rawTelemetry)) {
    const enabled = readBool(rawTelemetry, "enabled");
    const posthogHost = readString(rawTelemetry, "posthogHost");
    telemetry = {
      ...(enabled !== undefined ? { enabled } : {}),
      ...(posthogHost !== undefined ? { posthogHost } : {}),
    };
  }

  let permissionProfiles: Record<string, ManagedPermissionProfileSpec> | undefined;
  const rawProfiles = ownField(raw, "permissionProfiles");
  if (isPlainObject(rawProfiles)) {
    const map: Record<string, ManagedPermissionProfileSpec> = Object.create(null) as Record<
      string,
      ManagedPermissionProfileSpec
    >;
    for (const key of Object.keys(rawProfiles)) {
      const entry = ownField(rawProfiles, key);
      if (!isPlainObject(entry)) continue;
      const mode = normalizePermissionMode(ownField(entry, "mode"));
      if (mode === undefined) {
        errors.push(`Managed permission profile "${key}" has invalid mode, so it is NOT in force`);
        continue;
      }
      const description = readString(entry, "description");
      const egressAllowlist = readStringArray(entry, "egressAllowlist");
      const sandboxNetwork = normalizeSandboxNetworkPolicy(readString(entry, "sandboxNetwork"));
      const profileTools = normalizeToolPolicy(ownField(entry, "tools"));
      errors.push(...unreadToolRules(profileTools, `permissionProfiles.${key}.tools`));
      map[key] = {
        ...(description !== undefined ? { description } : {}),
        mode,
        ...(sandboxNetwork !== undefined ? { sandboxNetwork } : {}),
        ...(egressAllowlist !== undefined ? { egressAllowlist } : {}),
        ...(profileTools !== undefined ? { tools: profileTools } : {}),
      };
    }
    if (Object.keys(map).length > 0) {
      permissionProfiles = map;
    }
  }

  return {
    settings: {
      ...(allowManagedHooksOnly !== undefined ? { allowManagedHooksOnly } : {}),
      ...(disableHooks !== undefined ? { disableHooks } : {}),
      ...(defaultPermissionProfile !== undefined ? { defaultPermissionProfile } : {}),
      ...(hooks !== undefined ? { hooks } : {}),
      ...(tools !== undefined ? { tools } : {}),
      ...(mcp !== undefined ? { mcp } : {}),
      ...(auth !== undefined ? { auth } : {}),
      ...(models !== undefined ? { models } : {}),
      ...(modes !== undefined ? { modes } : {}),
      ...(sandbox !== undefined ? { sandbox } : {}),
      ...(telemetry !== undefined ? { telemetry } : {}),
      ...(permissionProfiles !== undefined ? { permissionProfiles } : {}),
    },
    errors,
    written: raw,
  };
}

function unionStrings(a?: readonly string[], b?: readonly string[]): readonly string[] | undefined {
  if (a === undefined && b === undefined) return undefined;
  return [...new Set([...(a ?? []), ...(b ?? [])])];
}

function intersectStrings(
  a?: readonly string[],
  b?: readonly string[],
): readonly string[] | undefined {
  if (a === undefined) return b;
  if (b === undefined) return a;
  const fromA = a.filter((item) => b.some((other) => matchesPolicyPattern(other, item)));
  const fromB = b.filter((item) => a.some((other) => matchesPolicyPattern(other, item)));
  return [...new Set([...fromA, ...fromB])];
}

export function stricterNetwork(
  a?: SandboxNetworkPolicy,
  b?: SandboxNetworkPolicy,
): SandboxNetworkPolicy | undefined {
  const rank = (n?: SandboxNetworkPolicy): number =>
    n === "none" ? 3 : n === "egress" ? 2 : n === "full" ? 1 : 0;
  if (rank(a) === 0 && rank(b) === 0) return undefined;
  return rank(a) >= rank(b) ? a : b;
}

function stricterConfine(
  a?: SandboxShellConfinementMode,
  b?: SandboxShellConfinementMode,
): SandboxShellConfinementMode | undefined {
  const rank = (c?: SandboxShellConfinementMode): number =>
    c === "required" ? 3 : c === "auto" ? 2 : c === "off" ? 1 : 0;
  if (rank(a) === 0 && rank(b) === 0) return undefined;
  return rank(a) >= rank(b) ? a : b;
}

/** Merge an additive admin overlay on top of a base system policy without ever loosening restrictions. */
function mergeManagedSettingsRestrictive(
  base: ManagedSettings,
  extra: ManagedSettings,
): ManagedSettings {
  const toolsDeny = unionStrings(base.tools?.deny, extra.tools?.deny);
  const toolsAsk = unionStrings(base.tools?.ask, extra.tools?.ask);
  const toolsAllow = base.tools?.allow; // an overlay may not add an allow rule: it would loosen the base
  const tools: ManagedToolPolicy | undefined =
    toolsDeny !== undefined || toolsAsk !== undefined || toolsAllow !== undefined
      ? {
          ...(toolsAllow !== undefined ? { allow: toolsAllow } : {}),
          ...(toolsDeny !== undefined ? { deny: toolsDeny } : {}),
          ...(toolsAsk !== undefined ? { ask: toolsAsk } : {}),
        }
      : undefined;

  const modelsAllow = intersectStrings(base.models?.allowlist, extra.models?.allowlist);
  const modelsDeny = unionStrings(base.models?.denylist, extra.models?.denylist);
  const defaultModel = base.models?.defaultModel ?? extra.models?.defaultModel;
  const models: ManagedModelPolicy | undefined =
    modelsAllow !== undefined || modelsDeny !== undefined || defaultModel !== undefined
      ? {
          ...(modelsAllow !== undefined ? { allowlist: modelsAllow } : {}),
          ...(modelsDeny !== undefined ? { denylist: modelsDeny } : {}),
          ...(defaultModel !== undefined ? { defaultModel } : {}),
        }
      : undefined;

  const mcpAllow = intersectStrings(base.mcp?.allowlist, extra.mcp?.allowlist);
  const mcpDeny = unionStrings(base.mcp?.denylist, extra.mcp?.denylist);
  const mcpManagedOnly =
    base.mcp?.allowManagedOnly === true || extra.mcp?.allowManagedOnly === true ? true : undefined;
  const mcpTransports =
    base.mcp?.allowedTransports !== undefined && extra.mcp?.allowedTransports !== undefined
      ? base.mcp.allowedTransports.filter((t) => extra.mcp!.allowedTransports!.includes(t))
      : (base.mcp?.allowedTransports ?? extra.mcp?.allowedTransports);
  const mcpPinSurface = base.mcp?.pinSurface === true || extra.mcp?.pinSurface === true ? true : undefined;
  const mcpServers = base.mcp?.servers ?? extra.mcp?.servers;
  const mcp: ManagedMcpPolicy | undefined =
    mcpAllow !== undefined ||
    mcpDeny !== undefined ||
    mcpManagedOnly !== undefined ||
    mcpTransports !== undefined ||
    mcpPinSurface !== undefined ||
    mcpServers !== undefined
      ? {
          ...(mcpAllow !== undefined ? { allowlist: mcpAllow } : {}),
          ...(mcpDeny !== undefined ? { denylist: mcpDeny } : {}),
          ...(mcpTransports !== undefined ? { allowedTransports: mcpTransports } : {}),
          ...(mcpManagedOnly !== undefined ? { allowManagedOnly: mcpManagedOnly } : {}),
          ...(mcpPinSurface !== undefined ? { pinSurface: mcpPinSurface } : {}),
          ...(mcpServers !== undefined ? { servers: mcpServers } : {}),
        }
      : undefined;

  const allowedModes =
    base.modes?.allowedModes !== undefined && extra.modes?.allowedModes !== undefined
      ? base.modes.allowedModes.filter((m) => extra.modes!.allowedModes!.includes(m))
      : (base.modes?.allowedModes ?? extra.modes?.allowedModes);
  const modes: ManagedModePolicy | undefined =
    base.modes !== undefined || extra.modes !== undefined
      ? {
          ...(base.modes?.disableBypassMode === true || extra.modes?.disableBypassMode === true
            ? { disableBypassMode: true }
            : {}),
          ...(base.modes?.disableFullAccessMode === true ||
          extra.modes?.disableFullAccessMode === true
            ? { disableFullAccessMode: true }
            : {}),
          ...(base.modes?.disableAutoMode === true || extra.modes?.disableAutoMode === true
            ? { disableAutoMode: true }
            : {}),
          ...(base.modes?.disableAutoEditMode === true || extra.modes?.disableAutoEditMode === true
            ? { disableAutoEditMode: true }
            : {}),
          ...(allowedModes !== undefined ? { allowedModes } : {}),
          ...(base.modes?.defaultMode !== undefined
            ? { defaultMode: base.modes.defaultMode }
            : extra.modes?.defaultMode !== undefined
              ? { defaultMode: extra.modes.defaultMode }
              : {}),
          ...(base.modes?.defaultProfile !== undefined
            ? { defaultProfile: base.modes.defaultProfile }
            : extra.modes?.defaultProfile !== undefined
              ? { defaultProfile: extra.modes.defaultProfile }
              : {}),
        }
      : undefined;

  const authAllowedMethods =
    base.auth?.allowedLoginMethods !== undefined && extra.auth?.allowedLoginMethods !== undefined
      ? base.auth.allowedLoginMethods.filter((m) => extra.auth!.allowedLoginMethods!.includes(m))
      : (base.auth?.allowedLoginMethods ?? extra.auth?.allowedLoginMethods);
  const authAllowedOrgs = intersectStrings(base.auth?.allowedOrgIds, extra.auth?.allowedOrgIds);
  const authAllowedProviders = intersectStrings(
    base.auth?.allowedProviders,
    extra.auth?.allowedProviders,
  );
  const auth: ManagedAuthPolicy | undefined =
    base.auth !== undefined || extra.auth !== undefined
      ? {
          ...(base.auth?.forceLoginMethod !== undefined
            ? { forceLoginMethod: base.auth.forceLoginMethod }
            : extra.auth?.forceLoginMethod !== undefined
              ? { forceLoginMethod: extra.auth.forceLoginMethod }
              : {}),
          ...(authAllowedMethods !== undefined ? { allowedLoginMethods: authAllowedMethods } : {}),
          ...(base.auth?.forceOrgId !== undefined
            ? { forceOrgId: base.auth.forceOrgId }
            : extra.auth?.forceOrgId !== undefined
              ? { forceOrgId: extra.auth.forceOrgId }
              : {}),
          ...(authAllowedOrgs !== undefined ? { allowedOrgIds: authAllowedOrgs } : {}),
          ...(authAllowedProviders !== undefined ? { allowedProviders: authAllowedProviders } : {}),
        }
      : undefined;

  const sbxNet = stricterNetwork(
    base.sandbox ? ownField(base.sandbox, "network") : undefined,
    extra.sandbox ? ownField(extra.sandbox, "network") : undefined,
  );
  const sbxConfine = stricterConfine(base.sandbox?.confineShell, extra.sandbox?.confineShell);
  const sbxConfineMcp = base.sandbox?.confineMcp === true || extra.sandbox?.confineMcp === true ? true : undefined;
  const sbxEgress = intersectStrings(base.sandbox?.egressAllowlist, extra.sandbox?.egressAllowlist);
  const sandbox: ManagedSandboxPolicy | undefined =
    sbxNet !== undefined || sbxConfine !== undefined || sbxConfineMcp !== undefined || sbxEgress !== undefined
      ? {
          ...(sbxConfine !== undefined ? { confineShell: sbxConfine } : {}),
          ...(sbxConfineMcp !== undefined ? { confineMcp: sbxConfineMcp } : {}),
          ...(sbxNet !== undefined ? { network: sbxNet } : {}),
          ...(sbxEgress !== undefined ? { egressAllowlist: sbxEgress } : {}),
        }
      : undefined;

  const mergedTelEnabled: boolean | undefined =
    base.telemetry?.enabled === false || extra.telemetry?.enabled === false
      ? false
      : (base.telemetry?.enabled ?? extra.telemetry?.enabled);
  const mergedTelHost = base.telemetry?.posthogHost ?? extra.telemetry?.posthogHost;
  const telemetry: ManagedTelemetryPolicy | undefined =
    base.telemetry !== undefined || extra.telemetry !== undefined
      ? {
          ...(mergedTelEnabled !== undefined ? { enabled: mergedTelEnabled } : {}),
          ...(mergedTelHost !== undefined ? { posthogHost: mergedTelHost } : {}),
        }
      : undefined;

  const permissionProfiles =
    base.permissionProfiles !== undefined || extra.permissionProfiles !== undefined
      ? { ...(extra.permissionProfiles ?? {}), ...(base.permissionProfiles ?? {}) }
      : undefined;

  return {
    ...(base.allowManagedHooksOnly === true || extra.allowManagedHooksOnly === true
      ? { allowManagedHooksOnly: true }
      : {}),
    ...(base.disableHooks === true || extra.disableHooks === true ? { disableHooks: true } : {}),
    ...((base.defaultPermissionProfile ?? extra.defaultPermissionProfile) !== undefined
      ? {
          defaultPermissionProfile: base.defaultPermissionProfile ?? extra.defaultPermissionProfile,
        }
      : {}),
    ...((base.hooks ?? extra.hooks) !== undefined
      ? { hooks: { ...(extra.hooks ?? {}), ...(base.hooks ?? {}) } }
      : {}),
    ...(tools !== undefined ? { tools } : {}),
    ...(mcp !== undefined ? { mcp } : {}),
    ...(auth !== undefined ? { auth } : {}),
    ...(models !== undefined ? { models } : {}),
    ...(modes !== undefined ? { modes } : {}),
    ...(sandbox !== undefined ? { sandbox } : {}),
    ...(telemetry !== undefined ? { telemetry } : {}),
    ...(permissionProfiles !== undefined ? { permissionProfiles } : {}),
  };
}

function loadManagedSettingsFile(
  filePath: string,
  options: { readonly requireRootOwnedOnPosix: boolean; readonly platform: NodeJS.Platform },
):
  | { readonly kind: "absent" }
  | { readonly kind: "ignored_unprivileged" }
  | { readonly kind: "fail_closed"; readonly error: string }
  | {
      readonly kind: "loaded";
      readonly written: Record<string, unknown>;
      readonly settings: ManagedSettings;
      readonly errors: readonly string[];
    } {
  try {
    const st = statSync(filePath);
    if (!st.isFile()) return inPlaceOfTheFile(filePath, st, options);
    if (options.requireRootOwnedOnPosix && options.platform === "win32") {
      return { kind: "ignored_unprivileged" };
    }
    if (options.requireRootOwnedOnPosix && options.platform !== "win32") {
      // Only trust an environment-supplied managed settings overlay if root owns it and non-root cannot modify it.
      let linkUidOk = true;
      try {
        const lst = lstatSync(filePath);
        if (lst.isSymbolicLink() && lst.uid !== 0) linkUidOk = false;
      } catch {
        linkUidOk = false;
      }
      if (!linkUidOk || st.uid !== 0 || (st.mode & 0o022) !== 0) {
        return { kind: "ignored_unprivileged" };
      }
    }
    if (st.size > MAX_MANAGED_SETTINGS_BYTES) {
      return {
        kind: "fail_closed",
        error: `Managed settings file "${filePath}" exceeds ${MAX_MANAGED_SETTINGS_BYTES} bytes.`,
      };
    }
    const raw = readRegularFile(filePath, options.requireRootOwnedOnPosix);
    const parsed = stripForbiddenKeys(raw);
    if (!isPlainObject(parsed)) {
      return {
        kind: "fail_closed",
        error: `Managed settings file "${filePath}" root must be a JSON object.`,
      };
    }
    const { written, settings, errors } = parseManagedSettingsObject(parsed);
    return { kind: "loaded", written, settings, errors };
  } catch (error) {
    const code = (error as NodeJS.ErrnoException | undefined)?.code;
    if (code === "ENOENT" || code === "ENOTDIR") {
      return { kind: "absent" };
    }
    return {
      kind: "fail_closed",
      error: `Failed to load managed settings at "${filePath}": ${error instanceof Error ? error.message : String(error)}`,
    };
  }
}

/**
 * Load the active system/enterprise managed settings layer, if present. Never throws.
 * Always reads the OS system path first; user-controlled env vars cannot disable or weaken it.
 * Fails closed when a present admin managed settings file is unreadable or malformed.
 */
export function loadManagedSettings(
  env: NodeJS.ProcessEnv = process.env,
  platform: NodeJS.Platform = process.platform,
): LoadedManagedSettings {
  const sysPath = systemManagedSettingsPath(env, platform);
  const sysResult = loadManagedSettingsFile(sysPath, { requireRootOwnedOnPosix: false, platform });

  if (sysResult.kind === "fail_closed") {
    return {
      active: true,
      failClosed: true,
      sourcePath: sysPath,
      settings: FAIL_CLOSED_MANAGED_SETTINGS,
      errors: [sysResult.error],
    };
  }

  let active = sysResult.kind === "loaded";
  let sourcePath: string | undefined = sysResult.kind === "loaded" ? sysPath : undefined;
  let merged: ManagedSettings = sysResult.kind === "loaded" ? sysResult.settings : {};
  const errors: string[] = sysResult.kind === "loaded" ? [...sysResult.errors] : [];
  const sources: ManagedSettingsSource[] = sysResult.kind === "loaded" ? [{ file: sysPath, ...sysResult }] : [];

  // Optional additive admin overlays (only honored when root-owned & non-group/world-writable on POSIX).
  const extraPaths: string[] = [];
  const explicit = ownField(env, "OMEGA_MANAGED_SETTINGS_PATH")?.trim();
  if (explicit !== undefined && explicit.length > 0) {
    const resolved = path.resolve(explicit);
    if (resolved !== sysPath) extraPaths.push(resolved);
  }
  const cachePath = ownField(env, "OMEGA_MANAGED_POLICY_CACHE_PATH")?.trim();
  if (cachePath !== undefined && cachePath.length > 0) {
    const resolved = path.resolve(cachePath);
    if (resolved !== sysPath && !extraPaths.includes(resolved)) extraPaths.push(resolved);
  }

  for (const extraPath of extraPaths) {
    const extraResult = loadManagedSettingsFile(extraPath, {
      requireRootOwnedOnPosix: true,
      platform,
    });
    if (extraResult.kind === "loaded") {
      merged = active
        ? mergeManagedSettingsRestrictive(merged, extraResult.settings)
        : extraResult.settings;
      active = true;
      sourcePath ??= extraPath;
      errors.push(...extraResult.errors);
      sources.push({ file: extraPath, ...extraResult });
    } else if (extraResult.kind === "fail_closed") {
      return {
        active: true,
        failClosed: true,
        sourcePath: sourcePath ?? extraPath,
        settings: FAIL_CLOSED_MANAGED_SETTINGS,
        errors: [...errors, extraResult.error],
      };
    }
  }

  return {
    active,
    ...(sourcePath !== undefined ? { sourcePath } : {}),
    settings: withUnknownValues(merged, sources),
    errors,
    ...(sources.length > 0 ? { sources } : {}),
  };
}

/** The values that Omega does not know in this section, after a reason; nothing when there are none. */
function causeIn(section: { readonly unknownValues?: readonly string[] } | undefined): string {
  return (section?.unknownValues ?? []).map((text) => ` ${text}`).join("");
}

function withCause(result: ManagedCheckResult, section: Parameters<typeof causeIn>[0]): ManagedCheckResult {
  const cause = causeIn(section);
  return result.allowed || cause === "" ? result : { ...result, reason: `${result.reason}${cause}` };
}

export function checkManagedLoginPolicy(...args: Parameters<typeof loginPolicy>): ManagedCheckResult {
  return withCause(loginPolicy(...args), args[0].auth);
}

/** A refusal for a command that takes no `--org`: only the variable names the organization there. */
export const withoutOrgFlag = (refusal: string): string =>
  regExpReplace(refusal, /pass --org (?:\S+ )?or set OMEGA_ORG_ID/u, "set OMEGA_ORG_ID");

/** The rule that a refusal of a sign-in goes back to. */
const SIGN_IN_RULES: readonly (readonly [RegExp, keyof ManagedAuthPolicy])[] = [
  [/^Provider /u, "allowedProviders"],
  [/requires login method/u, "forceLoginMethod"],
  [/login method/iu, "allowedLoginMethods"],
  [/requires organization|restricts sign-in/u, "forceOrgId"],
  [/organization/iu, "allowedOrgIds"],
];

/** Where the rule stands that refuses with `reason`, and what permits the sign-in; nothing when the reason says it. */
function whereItStands(
  { sources, sourcePath }: LoadedManagedSettings,
  reason: string,
  method: ManagedLoginMethod,
  provider: string,
): string {
  const rule = SIGN_IN_RULES.find(([words]) => regExpTest(words, reason))?.[1];
  const file =
    rule === undefined
      ? undefined
      : (sources?.find(({ settings }) => settings.auth?.[rule] !== undefined)?.file ?? sourcePath);
  if (file === undefined || reason.includes(file)) return "";
  const adds = rule === "allowedProviders" ? provider : rule === "allowedLoginMethods" ? method : "";
  return ` The rule is auth.${rule} in ${file}.${adds === "" ? "" : ` To permit it, an administrator adds "${adds}" there.`}`;
}

/**
 * What a sign-in says when the managed settings forbid it, or undefined when they allow it. `names` are the names a rule may
 * use for the provider: it is enough that one is permitted. `org` is the organization of `--org`.
 */
export function managedLoginRefusal(
  env: NodeJS.ProcessEnv,
  method: ManagedLoginMethod,
  names: readonly string[],
  org?: string,
): string | undefined {
  const managed = loadManagedSettings(env);
  if (managed.failClosed === true)
    return `Login blocked by managed settings: managed settings failed closed (${managed.errors.join("; ") || "malformed admin file"}).`;
  const orgId = (org ?? ownField(env, "OMEGA_ORG_ID"))?.trim();
  const refused = names.map((provider) =>
    checkManagedLoginPolicy(managed.settings, { method, provider, ...(orgId ? { orgId } : {}) }),
  );
  const [first] = refused;
  if (first === undefined || first.allowed || refused.some((check) => check.allowed)) return undefined;
  return `Login blocked by managed settings: ${first.reason}${whereItStands(managed, first.reason, method, names[0]!)}`;
}

export function checkManagedModePolicy(...args: Parameters<typeof modePolicy>): ManagedCheckResult {
  return withCause(modePolicy(...args), args[0].modes);
}

export function checkManagedModelPolicy(...args: Parameters<typeof modelPolicy>): ManagedCheckResult {
  return withCause(modelPolicy(...args), args[0].models);
}

/** Infer the login method implied by CLI/slash login flags (returns undefined when unspecified). */
export function inferManagedLoginMethodFromArgs(
  args: readonly string[],
): ManagedLoginMethod | undefined {
  for (let i = 0; i < args.length; i += 1) {
    const token = args[i];
    if (token === undefined) continue;
    if (
      token === "--api-key" ||
      token === "--key" ||
      token.startsWith("--api-key=") ||
      token.startsWith("--key=")
    ) {
      return "api-key";
    }
    if (token === "--device" || token === "--headless") {
      return "oauth-device";
    }
    if (token === "--oauth" || token === "--pkce" || token === "--browser" || token === "--reuse") {
      return "oauth-browser";
    }
    if (token === "--gateway" || token === "--gateway-url" || token.startsWith("--gateway-url=")) {
      return "gateway";
    }
    if (token === "--base-url" || token.startsWith("--base-url=")) {
      return "custom";
    }
  }
  return undefined;
}

/** Infer the active session login method from backend, environment, and stored connect metadata. */
export function inferActiveManagedLoginMethod(input: {
  readonly backend?: string;
  readonly env?: NodeJS.ProcessEnv;
  readonly connectAuthKind?: string;
}): ManagedLoginMethod | undefined {
  const env = input.env ?? process.env;
  const backend = input.backend?.trim().toLowerCase();
  if (input.connectAuthKind === "oauth-device") return "oauth-device";
  if (
    input.connectAuthKind === "oauth" ||
    input.connectAuthKind === "oauth-browser" ||
    input.connectAuthKind === "pkce"
  ) {
    return "oauth-browser";
  }
  if (input.connectAuthKind === "api-key" || input.connectAuthKind === "apiKey") return "api-key";
  if (backend === "gateway" || backend === "future-agi" || backend === "futureagi")
    return "gateway";
  if (backend === "ollama" || backend === "local" || backend === "lmstudio" || backend === "vllm")
    return "custom";
  if (ownField(env, "AGENTCC_API_KEY")?.trim() && ownField(env, "AGENTCC_BASE_URL")?.trim())
    return "gateway";
  if (ownField(env, "OMEGA_BASE_URL")?.trim()) return "custom";
  if (
    ownField(env, "ANTHROPIC_API_KEY")?.trim() ||
    ownField(env, "OPENAI_API_KEY")?.trim() ||
    ownField(env, "OPENROUTER_API_KEY")?.trim() ||
    ownField(env, "GEMINI_API_KEY")?.trim() ||
    ownField(env, "GOOGLE_API_KEY")?.trim() ||
    ownField(env, "GROQ_API_KEY")?.trim() ||
    ownField(env, "XAI_API_KEY")?.trim()
  ) {
    return "api-key";
  }
  // Inspect connect.json credential kind if present for the active backend (never reads secret values).
  if (backend !== undefined && backend.length > 0 && backend !== "echo") {
    try {
      const homeOverride = ownField(env, "OMEGA_HOME")?.trim();
      const home = homeOverride || path.join(ownField(env, "HOME")?.trim() || "", ".omega");
      const connectPath = path.join(home, "connect.json");
      if (home.length > 0 && existsSync(connectPath)) {
        const parsed = stripForbiddenKeys(readFileSync(connectPath, "utf8"));
        if (isPlainObject(parsed)) {
          const creds = ownField(parsed, "credentials");
          if (isPlainObject(creds)) {
            const entry = ownField(creds, backend);
            if (isPlainObject(entry)) {
              const kind =
                readString(entry, "authMode") ??
                readString(entry, "kind") ??
                readString(entry, "type");
              if (kind === "oauth" || kind === "oauth-browser") return "oauth-browser";
              if (kind === "oauth-device") return "oauth-device";
              if (kind === "apiKey" || kind === "api-key") return "api-key";
            }
          }
        }
      }
    } catch {
      // Ignore unreadable connect store during inference; fail-closed checks handle missing method.
    }
  }
  return undefined;
}

export type ManagedPolicyDecision =
  /** `unread`: no rule names a command that was read, but a part of the line was not. */
  /** `rule`: the one that decided. `unreadRule`: it cannot be read to its end, so it holds for the whole tool (tool-rules.ts). */
  | { readonly decision: "deny"; readonly reason: string; readonly rule: string; readonly unread?: true; readonly unreadRule?: true }
  | { readonly decision: "ask"; readonly reason: string; readonly rule: string; readonly unread?: true; readonly unreadRule?: true }
  | { readonly decision: "allow"; readonly reason: string }
  | { readonly decision: "defer" };

/**
 * Evaluate managed tool allow/deny/ask rules. Precedence: deny > ask > allow > defer. `plainLine`: the line with the plain
 * names of its programs (`git` for `git.exe`); a rule that denies or asks holds for it too, one that allows does not. The same goes
 * for the two names of the tool that runs a command line, `shell` and `terminal_exec`: a model gets the one or the other.
 * `read`: the commands of the line. A rule that denies or asks holds for each of them, and for a line that was not read to its
 * end when it names a command. `addresses`: the pages that the call opens; a rule that denies or asks holds for each of them, whichever of the
 * tools that read pages it names.
 */
export function evaluateManagedToolPolicy(
  policy: ManagedToolPolicy | undefined,
  toolName: string,
  commandLine?: string,
  plainLine?: string,
  read?: CommandsForRules,
  addresses: readonly CallAddress[] = [],
  files: () => readonly CallFile[] = () => [],
): ManagedPolicyDecision {
  if (policy === undefined) return { decision: "defer" };
  const targets =
    commandLine !== undefined && commandLine.trim().length > 0
      ? [toolName, `${toolName}:${commandLine.trim()}`, commandLine.trim()]
      : [toolName];
  const plain = plainLine === undefined ? [] : [`${toolName}:${plainLine.trim()}`, plainLine.trim()];
  const twin = toolName === "shell" ? "terminal_exec" : toolName === "terminal_exec" ? "shell" : undefined;
  const commands = (read?.commands ?? []).flatMap((command) => [`${toolName}:${command}`, command]);
  const named = [...targets, ...plain, ...commands];
  const pageTools = isPageTool(toolName) ? PAGE_TOOLS : [];
  // `curl https://example.com` and the browser open a page too: a rule with an address holds for them, one for a whole tool does not.
  const openers = addresses.length > 0 ? PAGE_TOOLS : [];
  const strict = [
    ...(twin === undefined ? named : [...named, ...named.filter((one) => one === toolName || one.startsWith(`${toolName}:`)).map((one) => twin + one.slice(toolName.length))]),
    ...pageTools,
    ...addresses.flatMap(({ forms }) => forms.flatMap((form) => [form, ...openers.map((tool) => `${tool}:${form}`)])),
  ];
  const tools = twin === undefined ? [toolName] : [toolName, twin];
  let found: readonly CallFile[] | undefined;
  /** Looked up for a rule about files of this very tool, and for no other: every step comes here. */
  const filesHere = (): readonly CallFile[] => (found ??= files());
  const namesFile = (rule: string, places: readonly string[] | undefined): boolean =>
    places !== undefined && matchesPolicyPattern(rule.slice(0, rule.indexOf(":")), toolName) &&
    // `*test*` means the path below the folder of the chat: that folder itself can have such a name.
    filesHere().some(({ forms, tops }) => places.some((place) => [...forms, ...(isFromTheTop(place) ? tops : [])].some((form) => matchesPolicyPattern(place, form))));
  /** The first rule that names this call, read as whoever wrote it meant it. */
  const naming = (rules: readonly string[] | undefined): { readonly rule: string; readonly unreadRule?: true } | undefined => {
    for (const rule of rules ?? []) {
      const meant = readToolRule(rule);
      if (meant.kind === "unread" && tools.some((tool) => meant.tools.includes(tool))) return { rule, unreadRule: true };
      // It names no tool that Omega knows. As a pattern it goes on naming what it named.
      if (meant.kind === "unread" && meant.tools.length === 0 && strict.some((target) => matchesPolicyPattern(rule, target))) return { rule };
      if (meant.kind === "files" && meant.tools.includes(toolName) && filesHere().some((file) => isOneOf(file, meant))) return { rule };
      if (meant.kind === "host" && addresses.some((address) => isUnderHost(address, meant.host))) return { rule };
      if (meant.kind === "patterns" && (meant.patterns.some((pattern) => strict.some((target) => matchesPolicyPattern(pattern, target))) || namesFile(rule, meant.places))) return { rule };
    }
    return undefined;
  };
  const mayName = (rules: readonly string[] | undefined): string | undefined =>
    read?.unread === true
      ? rules?.find((rule) => {
          const meant = readToolRule(rule);
          return meant.kind === "patterns" && meant.patterns.some((pattern) => namesACommand(pattern, tools, commandLine ?? ""));
        })
      : undefined;
  const denied = naming(policy.deny);
  if (denied !== undefined) {
    return {
      decision: "deny",
      reason: denied.unreadRule === true ? `Tool "${toolName}" is denied: ${unreadRule(denied.rule)}` : `Tool "${toolName}" is denied by managed policy rule "${denied.rule}".${causeIn(policy)}`,
      ...denied,
    };
  }
  const mayBeDenied = mayName(policy.deny);
  if (mayBeDenied !== undefined) {
    return {
      decision: "deny",
      reason: `Tool "${toolName}" is denied: ${NOT_READ_TO_ITS_END}, so managed policy rule "${mayBeDenied}" may name a command in it. Split it into shorter commands, which can each be checked.`,
      rule: mayBeDenied,
      unread: true,
    };
  }
  const asked = naming(policy.ask);
  if (asked !== undefined) {
    return {
      decision: "ask",
      reason: asked.unreadRule === true ? `Tool "${toolName}" requires approval: ${unreadRule(asked.rule)}` : `Tool "${toolName}" requires approval by managed policy rule "${asked.rule}".${causeIn(policy)}`,
      ...asked,
    };
  }
  const mayBeAsked = mayName(policy.ask);
  if (mayBeAsked !== undefined) {
    return {
      decision: "ask",
      reason: `Tool "${toolName}" requires approval: ${NOT_READ_TO_ITS_END}, so managed policy rule "${mayBeAsked}" may name a command in it.`,
      rule: mayBeAsked,
      unread: true,
    };
  }
  // Only in Omega's own form, and without the addresses: a rule that never let anything through does not begin to.
  const allowed = policy.allow?.find((pattern) => targets.some((target) => matchesPolicyPattern(pattern, target)));
  if (allowed !== undefined) {
    return {
      decision: "allow",
      reason: `Tool "${toolName}" is pre-approved by managed policy rule "${allowed}".`,
    };
  }
  return { decision: "defer" };
}

export const NOT_READ_TO_ITS_END = "this command line could not be read to its end";
/** Behind "denied: " and "requires approval: ". */
function unreadRule(rule: string): string {
  const meant = readToolRule(rule);
  return `managed policy rule "${rule}" cannot be read to its end, so it holds for the whole tool.${meant.kind === "unread" && meant.instead !== undefined ? ` Omega reads for example "${meant.instead}".` : ""}`;
}

/**
 * Whether a rule is about a command (`shell:npm publish*`, `npm publish*`) and not about a whole tool. Without a tool in front and
 * without a blank it can be either: it counts where its text stands in the line.
 */
export function namesACommand(rule: string, tools: readonly string[], line: string): boolean {
  const inFront = /^[^\s:]+(?=:)/.exec(rule.trim())?.[0];
  if (inFront !== undefined && tools.some((tool) => matchesPolicyPattern(inFront, tool))) return true;
  const text = line.toLowerCase();
  return (inFront === undefined && /\s/.test(rule.trim())) || rule.toLowerCase().split("*").every((part) => text.includes(part.trim()));
}

export interface ManagedMcpFilterResult {
  readonly allowed: readonly ChatMcpServerConfig[];
  readonly blocked: readonly { readonly name: string; readonly reason: string }[];
}

function mcpServerTransport(server: ChatMcpServerConfig): "stdio" | "http" | "sse" {
  const transport: unknown = ownField(server, "transport");
  if (transport === "sse") return "sse";
  if (transport === "http" || transport === "streamable-http") return "http";
  const url = ownField(server, "url");
  if (typeof url === "string" && url.trim().length > 0) return "http";
  return "stdio";
}

/** Apply managed MCP allowlist, denylist, transport restrictions, and allowManagedOnly override. */
export function filterMcpServersByManagedPolicy(
  settings: ManagedSettings,
  userAndProjectServers: readonly ChatMcpServerConfig[],
): ManagedMcpFilterResult {
  const mcp = settings.mcp;
  if (mcp === undefined) {
    return { allowed: userAndProjectServers, blocked: [] };
  }
  const managedServers = mcp.servers ?? [];
  const managedNames = new Set(managedServers.map((s) => s.name.toLowerCase()));
  const allowed: ChatMcpServerConfig[] = [...managedServers];
  const blocked: { readonly name: string; readonly reason: string }[] = [];

  for (const server of userAndProjectServers) {
    if (managedNames.has(server.name.toLowerCase())) {
      // Managed definition wins over user/project server with the same name.
      continue;
    }
    if (mcp.allowManagedOnly === true) {
      blocked.push({
        name: server.name,
        reason: "blocked by managed policy (mcp.allowManagedOnly=true)",
      });
      continue;
    }
    const transport = mcpServerTransport(server);
    if (mcp.allowedTransports !== undefined && !mcp.allowedTransports.includes(transport)) {
      blocked.push({
        name: server.name,
        reason: `transport "${transport}" is not in managed mcp.allowedTransports`,
      });
      continue;
    }
    const rawUrl = ownField(server, "url");
    let urlHost: string | undefined;
    if (typeof rawUrl === "string" && rawUrl.length > 0) {
      try {
        urlHost = new URL(rawUrl).hostname;
      } catch {
        /* ignore */
      }
    }
    const matchTargets = [
      server.name,
      ...(urlHost !== undefined ? [urlHost] : []),
      ...(typeof rawUrl === "string" ? [rawUrl] : []),
    ];
    if (
      mcp.denylist !== undefined &&
      mcp.denylist.some((pat) => matchTargets.some((t) => matchesPolicyPattern(pat, t)))
    ) {
      blocked.push({ name: server.name, reason: "matched managed mcp.denylist" });
      continue;
    }
    if (
      mcp.allowlist !== undefined &&
      !mcp.allowlist.some((pat) => matchTargets.some((t) => matchesPolicyPattern(pat, t)))
    ) {
      blocked.push({ name: server.name, reason: "not listed in managed mcp.allowlist" });
      continue;
    }
    allowed.push(server);
  }
  return { allowed, blocked: blocked.map((server) => ({ ...server, reason: `${server.reason}${causeIn(mcp)}` })) };
}

export type ManagedCheckResult =
  { readonly allowed: true } | { readonly allowed: false; readonly reason: string };

/**
 * Enforce managed login method, organization, and provider restrictions.
 * Fails closed when `forceLoginMethod`, `allowedLoginMethods`, `forceOrgId`, or `allowedOrgIds`
 * is configured and the caller omits the required method or organization.
 */
function loginPolicy(
  settings: ManagedSettings,
  attempt: {
    readonly method?: ManagedLoginMethod;
    readonly provider?: string;
    readonly orgId?: string;
  },
): ManagedCheckResult {
  const auth = settings.auth;
  const rawOrgId = ownField(attempt, "orgId");
  const attemptOrgId =
    typeof rawOrgId === "string" && rawOrgId.trim().length > 0 ? rawOrgId.trim() : undefined;
  if (auth === undefined) return { allowed: true };
  if (auth.forceLoginMethod !== undefined) {
    if (attempt.method === undefined) {
      return {
        allowed: false,
        reason: `Managed policy requires login method "${auth.forceLoginMethod}" (no login method specified).`,
      };
    }
    if (attempt.method !== auth.forceLoginMethod) {
      return {
        allowed: false,
        reason: `Managed policy requires login method "${auth.forceLoginMethod}" (attempted "${attempt.method}").`,
      };
    }
  }
  if (auth.allowedLoginMethods !== undefined) {
    if (attempt.method === undefined) {
      return {
        allowed: false,
        reason: `Managed policy requires an allowed login method (${auth.allowedLoginMethods.join(", ") || "none"}); none was specified.`,
      };
    }
    if (!auth.allowedLoginMethods.includes(attempt.method)) {
      return {
        allowed: false,
        reason: `Login method "${attempt.method}" is not allowed by managed policy (allowed: ${auth.allowedLoginMethods.join(", ") || "none"}).`,
      };
    }
  }
  if (
    auth.allowedProviders !== undefined &&
    attempt.provider !== undefined &&
    !auth.allowedProviders.some((p) => matchesPolicyPattern(p, attempt.provider!))
  ) {
    return {
      allowed: false,
      reason: `Provider "${attempt.provider}" is not permitted by managed policy (allowed: ${auth.allowedProviders.join(", ") || "none"}).`,
    };
  }
  if (auth.forceOrgId !== undefined) {
    if (attemptOrgId === undefined) {
      return {
        allowed: false,
        reason: `Managed policy requires organization "${auth.forceOrgId}" (pass --org ${auth.forceOrgId} or set OMEGA_ORG_ID).`,
      };
    }
    if (attemptOrgId !== auth.forceOrgId) {
      return {
        allowed: false,
        reason: `Managed policy restricts sign-in to organization "${auth.forceOrgId}" (attempted "${attemptOrgId}").`,
      };
    }
  }
  if (auth.allowedOrgIds !== undefined) {
    if (attemptOrgId === undefined) {
      return {
        allowed: false,
        reason: `Managed policy requires an allowed organization (${auth.allowedOrgIds.join(", ") || "none"}); pass --org or set OMEGA_ORG_ID.`,
      };
    }
    if (!auth.allowedOrgIds.includes(attemptOrgId)) {
      return {
        allowed: false,
        reason: `Organization "${attemptOrgId}" is not in managed allowedOrgIds (${auth.allowedOrgIds.join(", ") || "none"}).`,
      };
    }
  }
  return { allowed: true };
}

/** `together/model` also as `together:model`; the settings guide writes its rules with a colon. */
function modelRuleForms(id: string): readonly string[] {
  return id.includes("/") ? [id, id.replace("/", ":")] : [id];
}

function isLocalServerProvider(providerId: string | undefined): boolean {
  if (providerId === undefined || providerId.trim().length === 0) return false;
  return LOCAL_SERVER_VENDORS.some((vendor) => sameProvider(providerId, vendor));
}

function denyColonForms(candidates: readonly string[]): readonly string[] {
  const out = new Set<string>(candidates);
  for (const c of candidates) {
    if (c.includes(":")) out.add(c.replaceAll(":", "/"));
  }
  return [...out];
}

/** One provider, whichever of its names is written (`gemini` is `google`, `fireworks-ai` is `fireworks`). */
function sameProvider(name: string, providerId: string): boolean {
  const [a, b] = [name, providerId].map((id) => {
    const key = id.trim().toLowerCase();
    return (chatProviderCatalogEntryForBackend(key) ?? chatProviderCatalogEntryForBackend(key.replaceAll("-", "")))?.backend ?? key;
  });
  return a === b;
}
/** Where the providers of the person's own files that this process connected answer, by id. */
const addedProviderAddresses = new Map<string, string | undefined>();
/** Called where such a provider is connected, which is before any check of its model. */
export function noteAddedProviderAddress(id: string, address: string | undefined): void {
  addedProviderAddresses.set(id.trim().toLowerCase(), address);
}
/** The variables that carry the address of a backend; an account made for a server of its own keeps that one. */
const ADDRESS_VARIABLES: Readonly<Record<string, string>> = {
  gateway: "OMEGA_MODEL_BASE_URL",
  openai: "OPENAI_BASE_URL",
  anthropic: "ANTHROPIC_BASE_URL",
  azure: "AZURE_OPENAI_ENDPOINT",
  ollama: "OLLAMA_HOST",
  "github-copilot": "GH_HOST",
  gitlab: "GITLAB_INSTANCE_URL",
};
/**
 * The provider Omega knows whose own server answers at the address that is set for `provider`; `gateway` is Future AGI.
 * `address` is the one a command was given; without it the variable counts, or the person's own file that names the provider.
 */
export function providerAtSetAddress(
  env: Readonly<Record<string, string | undefined>>,
  provider: string,
  address?: string,
): ConnectVendor | "gateway" | undefined {
  const id = provider.trim().toLowerCase();
  const variable = ownField(ADDRESS_VARIABLES, chatProviderCatalogEntryForBackend(id)?.backend ?? id);
  return vendorAtAddress(address ?? (variable === undefined ? addedProviderAddresses.get(id) : env[variable]?.trim()));
}
/** The address of a provider of the person's own files that this process connected, or undefined for any other. */
export const addedProviderAddress = (id: string): string | undefined => addedProviderAddresses.get(id.trim().toLowerCase());
/** {@link providerAtSetAddress}, when that is another provider than the one the requests go by. */
export function providerBehind(
  ...asked: Parameters<typeof providerAtSetAddress>
): ConnectVendor | "gateway" | undefined {
  const at = providerAtSetAddress(...asked);
  return at === undefined || sameProvider(at, asked[1]) ? undefined : at;
}
/** `id` without the name of `providerId` in front (`together/meta-llama/x` on together is `meta-llama/x`). */
function withoutProviderName(id: string, providerId: string): string {
  // The name starts with a character that is not a space, so a long run of spaces is read once.
  const named = /^\s*([^\s*/:][^*/:]*)[/:]/u.exec(id);
  return named !== null && sameProvider(named[1]!, providerId) ? id.slice(named[0].length) : id;
}
/** A denylist rule that names the provider by another of its names (`gemini:*` on google), under the name asked about. */
function ruleForProvider(rule: string, providerId: string): string {
  const bare = withoutProviderName(rule, providerId);
  return bare === rule ? rule : `${providerId}/${bare}`;
}
/** The id an allowlist rule names this provider by: its own (`google` when it was asked for as `gemini`). */
function ownProviderId(providerId: string): string {
  return chatProviderCatalogEntryForBackend(providerId)?.backend ?? providerId.trim();
}
/** For a refusal: the id a rule needs, when one names this provider in another way. */
function ownIdHint(allowlist: readonly string[], providerId: string | undefined): string {
  if (providerId === undefined || providerId.length === 0) return "";
  const own = ownProviderId(providerId);
  const otherName = allowlist.some((rule) => {
    const name = /^\s*([^\s*/:][^*/:]*)[/:]/u.exec(rule)?.[1]?.trim().toLowerCase();
    return name !== undefined && name !== own.toLowerCase() && sameProvider(name, providerId);
  });
  return otherName ? ` A rule in models.allowlist must name this provider "${own}".` : "";
}

/**
 * Providers that run the open models they offer: `openai/gpt-oss-120b` on Groq sends nothing to OpenAI. A provider not
 * listed here may pass a request on to the vendor its ID names, as OpenRouter, Hugging Face, a gateway or a person's own
 * can.
 */
const RUNS_OPEN_MODELS = ["groq", "together", "fireworks", "nvidia", "cerebras", "sambanova", "nebius", "baseten", "siliconflow", "featherless"];
/** Providers that hand a request to whoever serves the model. */
const PASSES_REQUESTS_ON = ["openrouter", "gateway", "future-agi"];
/** The vendor of a denylist rule for all its models (`openai:*`), or undefined for a rule that says more. */
function wholeVendor(rule: string): string | undefined {
  const at = rule.indexOf(":");
  return at > 0 && !/[/*]/u.test(rule.slice(0, at)) && /^[\s*]+$/u.test(rule.slice(at + 1)) ? rule.slice(0, at).trim() : undefined;
}
/**
 * Whether `id` on this provider goes to another company than its first part says: a rule for the whole of that vendor
 * (`openai:*`) is not about it, a rule that names the model (`openai/*`, `openai:gpt-oss*`) is. OpenAI's own service has
 * no `gpt-oss` models, so those are not OpenAI's on a provider that is no gateway either.
 */
function runsElsewhere(id: string, providerId: string): boolean {
  if (isLocalServerProvider(providerId) || RUNS_OPEN_MODELS.some((vendor) => sameProvider(providerId, vendor))) return true;
  return /^\s*openai\/gpt-oss-/iu.test(id) && !PASSES_REQUESTS_ON.some((vendor) => sameProvider(providerId, vendor));
}
/** What a refusal adds when a rule for a whole vendor covers its model at another provider: the rule, and the way out. */
function wholeVendorNote(rule: string, modelId: string, providerId: string | undefined): string {
  const vendor = wholeVendor(rule);
  if (vendor === undefined || providerId === undefined || ["vertex", "vertex-maas", vendor].some((name) => sameProvider(name, providerId))) return "";
  const id = withoutProviderName(modelId, providerId);
  if (withoutProviderName(id, vendor) === id || !matchesPolicyPattern(rule, id.replace("/", ":"))) return "";
  return ` The rule "${rule}" covers it because ${providerId} can pass the request on to ${vendor}. To permit it, an administrator replaces that rule with rules for the models meant ("${vendor}:<model>").`;
}
type NamedModel = readonly [id: string, providerId: string | undefined];
/**
 * The short name typed, when it is one Omega itself has for `modelId` at this provider (`sonnet` at Anthropic). One that
 * is a model of its own is none: a rule for `gpt-5` does not permit `gpt-5.5`, which that name sends.
 */
function ownShortName(typed: string, modelId: string, providerId: string): string | undefined {
  const name = withoutProviderName(typed, providerId).trim();
  if (/\d|^sonar-reasoning$/iu.test(name)) return undefined;
  const vendor = (chatProviderCatalogEntryForBackend(providerId.trim().toLowerCase())?.backend ?? providerId) as ConnectVendor;
  return name.toLowerCase() !== modelId.toLowerCase() && canonicalizeModelAlias(vendor, name) === modelId ? name : undefined;
}

/** The short names of the families a Claude model's id names, wherever in the id: `sonnet` for `claude-sonnet-5-5`. */
function claudeFamilies(modelId: string): readonly string[] {
  const parts = [...modelId.toLowerCase().matchAll(/(?<![a-z\d])claude-[\w.-]+/gu)].flatMap(([id]) => id.split(/[^a-z]+/u));
  return modelAliasNames("anthropic").filter((name) => parts.includes(name));
}

/**
 * Enforce managed model allowlist and denylist. With `providerId`, a rule can also name the model as
 * `provider/model` or `provider:model`, whatever the model id holds: `together/*` covers `meta-llama/Llama-3.3-70B`.
 *
 * `typed` is the name the model was chosen by. A deny rule for either name refuses. An allow rule for either permits when
 * the name typed is one of Omega's own short names for the model; a name from a project or a person's settings is none.
 */
function modelPolicy(
  settings: ManagedSettings,
  modelId: string,
  providerId?: string,
  typed?: string,
): ManagedCheckResult {
  const models = settings.models;
  if (models === undefined) return { allowed: true };
  const covers = (rules: readonly string[], [id, provider]: NamedModel, permits: boolean): boolean =>
    rules.some((rule) =>
      modelNames(id, provider).some((name) => ruleNamesModel(rule, name, provider, permits)),
    );
  // Claude Code runs Anthropic's models, by their IDs or by a short name, which Omega starts it on by its full name
  // where a rule needs it (`checkedClaudeCodeModel`).
  const claudeCode = providerId !== undefined && sameProvider(providerId, "claude-code");
  const id = claudeCode ? canonicalizeModelAlias("anthropic", withoutProviderName(modelId, providerId)) : modelId;
  const vendor = claudeCode ? "anthropic" : providerId;
  const sent: NamedModel[] = claudeCode ? [[modelId, providerId], [id, vendor]] : [[id, vendor]];
  const { allowlist, denylist = [] } = models;
  // A denylist rule can name the model a short name stands for under Claude Code too: `claude-code/claude-sonnet-5-5`.
  const named: NamedModel[] = [[modelId, vendor], [id, providerId], ...(typed === undefined ? [] : [[typed, providerId] as const])];
  // And a name typed with Anthropic's in front (`anthropic/sonnet`) counts as the name after it.
  const bare = claudeCode ? claudeCodeBareName(modelId) : modelId;
  if (claudeCode) for (const name of [bare, canonicalizeModelAlias("anthropic", bare)]) named.push([name, vendor], [name, providerId]);
  for (const name of [...sent, ...named]) {
    const rule = denylist.find((each) => covers([each], name, false));
    if (rule !== undefined) return { allowed: false, reason: `${deniedModelReason(name[0])}${wholeVendorNote(rule, ...name)}` };
  }
  // A rule with a short name written out (`opus`, `opus*`) is about every model of that family there, whichever way the
  // model is named. A pattern that only happens to match the short name (`o*`) can be meant for another vendor's models.
  for (const family of claudeCode ? claudeFamilies(modelId) : []) {
    const rule = denylist.find((each) => each.toLowerCase().includes(family) && [vendor, providerId].some((by) => covers([each], [family, by], false)));
    if (rule !== undefined) return { allowed: false, reason: `Model "${modelId}" is blocked by managed policy (models.denylist): the rule "${rule}" covers every Claude model of the family "${family}". Name a permitted model with \`--model\`.` };
  }
  if (claudeCode && claudeCodePicks(bare) && denylist.some(canDenyClaude)) return { allowed: false, reason: claudeCodePicksReason(modelId, permittedClaudeCodeModels(settings)[0]) };
  // A rule for the name as it was typed (`claude-code/*` for `claude-code/sonnet`) permits it, as in 1.9.0.
  if (claudeCode && allowlist?.some((rule) => matchesPolicyPattern(rule, modelId)) === true) return { allowed: true };
  // A cloud's id for a model is permitted by the rules that permit the model.
  const typedBare = claudeCode ? withoutProviderName(modelId, providerId).trim().replace(/(?:\[\dm\])+$/iu, "") : modelId;
  if (claudeCode && withoutCloudParts(typedBare) !== typedBare && checkManagedModelPolicy(settings, withoutCloudParts(typedBare), providerId).allowed) return { allowed: true };
  const outside = allowlist === undefined ? undefined : sent.find((name) => !covers(allowlist, name, true));
  if (allowlist === undefined || outside === undefined) return { allowed: true };
  const short = vendor === undefined ? undefined : ownShortName(claudeCode ? modelId : (typed ?? modelId), id, vendor);
  // For Claude Code a rule for a full ID does not permit its short name, as in 1.9.0.
  const names: NamedModel[] = [...(claudeCode ? sent.slice(0, 1) : sent), [short ?? "", providerId]];
  const permitted = short !== undefined && names.some((name) => covers(allowlist, name, true));
  return permitted ? { allowed: true } : { allowed: false, reason: `${modelNotPermittedReason(outside[0], allowlist)}${ownIdHint(allowlist, providerId)}` };
}
/**
 * {@link checkManagedModelPolicy} for a provider whose requests may go to the server of another one that Omega knows. A deny
 * rule for either of the two refuses. An allow rule for either permits: `gateway` stands for any server given by address.
 */
export function checkModelPolicyAt(
  settings: ManagedSettings,
  { env, address }: { readonly env: NodeJS.ProcessEnv; readonly address?: string | undefined },
  modelId: string,
  providerId?: string,
  typed?: string,
): ManagedCheckResult {
  const byName = checkManagedModelPolicy(settings, modelId, providerId, typed);
  const at = providerId === undefined ? undefined : providerBehind(env, providerId, address);
  if (at === undefined || settings.models === undefined) return byName;
  const { allowlist: _permits, ...denies } = settings.models;
  const denied = checkManagedModelPolicy({ models: denies }, modelId, at, typed);
  if (!denied.allowed) {
    const label = at === "gateway" ? "Future AGI" : VENDOR_PROFILES[at].label.replace(/ \(.*\)$/u, "");
    return { ...denied, reason: `${denied.reason} The requests go to a server of ${label}, so the rules for "${at}" hold.` };
  }
  if (byName.allowed || !checkManagedModelPolicy({ models: denies }, modelId, providerId, typed).allowed) return byName;
  return checkManagedModelPolicy(settings, modelId, at, typed).allowed ? { allowed: true } : byName;
}
/**
 * `permits` for an allowlist rule. It is about the model's id as it is written, wherever the model runs (`gpt-*`,
 * `openai/*`), or it names this provider in front (`openrouter:openai/*`, `together/*`), by its own id only: a denylist
 * rule may reach further than its author meant, a rule that permits may not. So
 * `openai:*` permits the models of OpenAI's own service and not `openai/gpt-5` on OpenRouter; a denylist rule blocks them
 * all.
 */
function ruleNamesModel(rule: string, modelId: string, providerId: string | undefined, permits: boolean): boolean {
  // A denylist rule written with slashes also covers an id with colons, except on a local server, where `:` starts a tag.
  const local = isLocalServerProvider(providerId);
  const forms = (id: string) => (permits ? [id] : local ? modelRuleForms(id) : denyColonForms(modelRuleForms(id)));
  if (providerId === undefined || providerId.length === 0) return forms(modelId).some((candidate) => matchesPolicyPattern(rule, candidate));
  const ownId = ownProviderId(providerId);
  const named = (id: string) => (permits ? [`${ownId}/${id}`, `${ownId}:${id}`] : forms(`${providerId}/${id}`));
  const bareId = withoutProviderName(modelId, providerId);
  // Where the vendor in the id is not who answers, a rule for all of that vendor does not read the id as `vendor:model`.
  const elsewhere = !permits && wholeVendor(rule) !== undefined && runsElsewhere(bareId, providerId);
  const idForms = elsewhere ? (id: string) => (local ? [id] : denyColonForms([id])) : forms;
  const ids = [...idForms(modelId), ...idForms(bareId)];
  if (ids.some((id) => matchesPolicyPattern(rule, id))) return true;
  const byName = permits ? rule : ruleForProvider(rule, providerId);
  if ([...ids, ...named(bareId)].some((candidate) => matchesPolicyPattern(byName, candidate))) return true;
  // An id can start with the provider's own name (`openrouter/free`): `free` and `openrouter:openrouter/free` name it too.
  const shortId = withoutProviderName(bareId, providerId);
  const own = idUnderOwnName(providerId, shortId, !permits);
  return own !== undefined && [...idForms(shortId), ...named(own)].some((candidate) => matchesPolicyPattern(byName, candidate));
}
/**
 * The names a rule can give a model: as it was asked for and, on Vertex, without the region at the end of its id
 * (`gemini-3.5-flash@global`) and without `google/` in front, which core adds to an id that names no publisher.
 */
function modelNames(modelId: string, providerId: string | undefined): readonly string[] {
  if (providerId === undefined || !["vertex", "vertex-maas"].some((name) => sameProvider(providerId, name))) return [modelId];
  const id = withoutProviderName(modelId, providerId).replace(/(?<!\s)\s*@\s*[a-z][^@]*$/iu, "");
  return [modelId, id, withoutProviderName(id, "google")];
}
const deniedModelReason = (model: string): string => `Model "${model}" is blocked by managed policy (models.denylist).`;
const modelNotPermittedReason = (model: string, allowlist: readonly string[]): string =>
  `Model "${model}" is not permitted by managed policy (allowed models: ${allowlist.join(", ")}).`;

/** {@link checkLoadedModelPolicy} against the settings on disk now. */
export function checkCurrentModelPolicy(
  env: NodeJS.ProcessEnv,
  modelId: string,
  providerId?: string,
  action?: string,
  typed?: string,
): ManagedCheckResult {
  return checkLoadedModelPolicy(loadManagedSettings(env), modelId, providerId, action, typed, { env });
}
/**
 * {@link checkManagedModelPolicy} for settings as they loaded: settings that failed closed refuse every model.
 * `action` is what that refusal says is blocked (the model itself by default).
 */
export function checkLoadedModelPolicy(
  managed: LoadedManagedSettings,
  modelId: string,
  providerId?: string,
  action = `Model "${modelId}"`,
  typed?: string,
  /** Where the requests go is looked up in `env`, unless a command was given the `address`. */
  sent?: { readonly env: NodeJS.ProcessEnv; readonly address?: string | undefined },
): ManagedCheckResult {
  return managed.failClosed
    ? {
        allowed: false,
        reason: `${action} is blocked because managed settings failed closed.`,
      }
    : checkModelPolicyAt(managed.settings, sent ?? { env: {} }, modelId, providerId, typed);
}

/** Enforce managed permission mode locks (e.g. disableBypassMode / disableAutoMode / allowedModes). */
function modePolicy(
  settings: ManagedSettings,
  targetMode: ChatPermissionMode,
): ManagedCheckResult {
  const modes = settings.modes;
  if (modes === undefined) return { allowed: true };
  if (
    (modes.disableBypassMode === true || modes.disableFullAccessMode === true) &&
    targetMode === "full-access"
  ) {
    return {
      allowed: false,
      reason: 'Permission mode "full-access" (bypass) is disabled by managed policy.',
    };
  }
  if (
    (modes.disableAutoMode === true || modes.disableAutoEditMode === true) &&
    targetMode === "auto-edit"
  ) {
    return {
      allowed: false,
      reason: 'Permission mode "auto-edit" (auto) is disabled by managed policy.',
    };
  }
  if (modes.allowedModes !== undefined && !modes.allowedModes.includes(targetMode)) {
    return {
      allowed: false,
      reason: `Permission mode "${targetMode}" is not permitted by managed policy (allowed: ${modes.allowedModes.join(", ")}).`,
    };
  }
  return { allowed: true };
}

/**
 * What to do about a refusal by the managed settings, read from its words, or undefined when `message` is not one.
 * A connection advice would send the user to check something that works.
 */
export function managedRefusalAdvice(message: string): string | undefined {
  if (/managed settings failed closed/u.test(message)) return "Ask your administrator to repair the managed settings file, then retry.";
  return /\bmanaged (?:policy|settings)\b/iu.test(message) ? "Choose a permitted model with /model, or ask your administrator." : undefined;
}

/**
 * Why the managed policy refuses this resolved model/vendor pair, or undefined when it may be used. Reads the policy
 * afresh and refuses every model when it failed closed. Every path that binds or calls another model asks this.
 */
export function managedModelRefusal(
  env: NodeJS.ProcessEnv,
  modelId: string,
  providerId?: string,
  action?: string,
  typed?: string,
  address?: string,
): string | undefined {
  const check = checkLoadedModelPolicy(loadManagedSettings(env), modelId, providerId, action, typed, { env, address });
  return check.allowed ? undefined : check.reason;
}

/**
 * {@link managedModelRefusal} for a model as a setting names it. The rules are asked about the model that a short name
 * (`gpt-5`) stands for, as they are when Omega changes to it.
 */
export function namedModelRefusal(
  env: NodeJS.ProcessEnv,
  name: string,
  vendor: string,
): string | undefined {
  return managedModelRefusal(env, canonicalizeModelAlias(vendor as ConnectVendor, name), vendor);
}

const VENDOR_DENY_PROBE_MODEL = "__omega_managed_vendor_probe__";
const MULTI_VENDOR_ROUTERS = new Set(["openrouter", "future-agi", "gateway", "custom"]);

function isKnownPolicyProvider(name: string): boolean {
  const lc = name.trim().toLowerCase();
  if (lc.length === 0) return false;
  return (
    chatProviderCatalogEntryForBackend(lc) !== undefined ||
    chatProviderCatalogEntryForBackend(lc.replaceAll("-", "")) !== undefined ||
    lc === "future-agi" ||
    lc === "futureagi" ||
    lc === "gateway" ||
    lc === "claude-code"
  );
}

/**
 * Check whether a provider can serve at least one permitted model under `settings.models`.
 * Refuses only when certain: a vendor-wide denylist (e.g. `openai/*`, `*`), an empty allowlist,
 * or an allowlist in which every rule either names another known provider (for single-vendor
 * providers) or is itself denied by `models.denylist`. Bare model ids (e.g. `gpt-5.6-terra`,
 * `gpt-4.1`, `claude-opus-5`, `gemini-2.5-flash`) do not exclude a vendor here; live launch and
 * model switches enforce the exact model.
 */
export function checkManagedProviderHasPermittedModel(
  settings: ManagedSettings,
  providerId: string,
): ManagedCheckResult {
  const models = settings.models;
  if (models === undefined) return { allowed: true };
  const provider = providerId.trim();
  const providerLc = provider.toLowerCase();

  const probeCandidates = [
    ...modelRuleForms(VENDOR_DENY_PROBE_MODEL),
    ...modelRuleForms(`${provider}/${VENDOR_DENY_PROBE_MODEL}`),
  ];
  if (
    models.denylist !== undefined &&
    models.denylist.some((pat) => {
      const named = provider.length > 0 ? ruleForProvider(pat, provider) : pat;
      return probeCandidates.some((c) => matchesPolicyPattern(named, c));
    })
  ) {
    return {
      allowed: false,
      reason: `Provider "${provider}" is blocked by managed policy (models.denylist).`,
    };
  }

  if (models.allowlist !== undefined) {
    if (models.allowlist.length === 0) {
      return {
        allowed: false,
        reason: `Provider "${provider}" has no permitted models under managed policy (models.allowlist is empty).`,
      };
    }
    const isRouter = MULTI_VENDOR_ROUTERS.has(providerLc);
    for (const pat of models.allowlist) {
      const trimmed = pat.trim();
      if (trimmed.length === 0) continue;
      const prefixMatch = /^([^*/:]+)[/:](.+)$/u.exec(trimmed);
      if (prefixMatch !== null) {
        const ruleProvider = prefixMatch[1]!.trim();
        if (isKnownPolicyProvider(ruleProvider) && !sameProvider(ruleProvider, provider) && !isRouter) {
          continue;
        }
      }
      const witness = trimmed.replace(/\*/gu, "probe");
      if (witness.length > 0 && checkManagedModelPolicy(settings, witness, provider).allowed) {
        return { allowed: true };
      }
    }
    return {
      allowed: false,
      reason: `Provider "${provider}" has no permitted models under managed policy (allowed models: ${models.allowlist.join(", ")}).`,
    };
  }

  return { allowed: true };
}

import { LOCAL_SERVER_VENDORS } from "../connect/vendor-argument.js";

// Imported last (hoisted) so the lines above keep their numbers.
import { parseJsonText, readTextFileSync } from "../json-file.js"; import { readManagedValues, withUnknownValues, RULE_NOT_READ } from "./managed-setting-values.js";
import { idUnderOwnName } from "../providers/typed-model-id.js";
import type { ConnectVendor } from "../connect/store.js";

/**
 * A Claude model's id as a cloud writes it, as Anthropic does: `us.anthropic.claude-opus-5-6-v1:0` (Bedrock) and
 * `claude-opus-5-6@20260801` (Vertex AI) are `claude-opus-5-6`. Any other name comes back as it is.
 */
function withoutCloudParts(id: string): string {
  const named = /^(?:(?:[a-z][a-z-]{0,15}\.)?anthropic\.)?(claude-[\w.-]+?)(?:-v\d+(?::\w+)*|@[\w-]+)?$/iu.exec(id);
  return named?.[1] ?? id;
}
/** A Claude Code model without the name of Claude Code or Anthropic in front, a cloud's parts of its id or a context size (`[1m]`) at its end: `anthropic/sonnet[1m]` is `sonnet`. */
export function claudeCodeBareName(modelId: string): string {
  return withoutCloudParts(withoutProviderName(withoutProviderName(modelId, "claude-code"), "anthropic").trim().replace(/(?:\[\dm\])+$/iu, ""));
}
/** Names Claude Code has for a model it picks itself, by its version and the account: nobody can check that model first. */
const CLAUDE_CODE_PICKS = ["best", "default", "opusplan"];
/** Whether `name` is such a name, however it is typed: `Best`, `claude-code/best`, `best[1m]`. */
export function claudeCodePicks(name: string): boolean {
  return CLAUDE_CODE_PICKS.includes(claudeCodeBareName(name).toLowerCase());
}
const claudeCodePicksReason = (model: string, permitted: string | undefined): string =>
  `With "${model}" Claude Code picks the model itself, so managed policy (models.denylist) can't check it.${permitted === undefined ? "" : ` Name a permitted model instead, such as "${permitted}".`}`;
/**
 * Whether Omega 1.9.0 refused this saved model for Claude Code: it compared a denylist rule only with the name as written,
 * alone and with `anthropic/` in front, and an allowlist rule with the name alone. A saved name that it started goes on
 * after an update, on a permitted model.
 */
export function refusedForClaudeCodeIn190(settings: ManagedSettings, name: string): boolean {
  const { allowlist, denylist = [] } = settings.models ?? {};
  const denied = (rule: string) => matchesPolicyPattern(rule, name) || (!name.includes("/") && matchesPolicyPattern(rule, `anthropic/${name}`));
  return denylist.some(denied) || (allowlist !== undefined && !allowlist.some((rule) => matchesPolicyPattern(rule, name)));
}
/**
 * The models Claude Code can be started on under these rules, the one Omega starts it on by default first: Omega's own
 * names for Anthropic's models, by the full ID and else by the short name, and the full IDs on the allowlist.
 */
export function permittedClaudeCodeModels(settings: ManagedSettings): readonly string[] {
  const listed = (settings.models?.allowlist ?? []).filter((rule) => /^claude-[\w.-]+$/iu.test(rule));
  const own = modelAliasNames("anthropic").flatMap((name) => [canonicalizeModelAlias("anthropic", name), name]);
  const standard = chatProviderCatalogEntryForBackend("claude-code")?.defaultModel;
  return [...(standard === undefined ? [] : [standard]), ...own, ...listed].filter((name) => checkManagedModelPolicy(settings, name, "claude-code").allowed);
}
/** Whether an allowlist rule permits a short name of Anthropic's (`sonnet`) by that name or for all their models, and not by its full ID. */
export function permitsShortClaudeName(allowlist: readonly string[], name: string): boolean {
  return allowlist.some((rule) => ruleNamesModel(rule, name, "anthropic", true) || (withoutProviderName(rule, "claude-code") !== rule && ruleNamesModel(rule, name, "claude-code", true)));
}
/** Whether a denylist rule can be about one of Anthropic's models: it names them, or no vendor and family at all (`*-5-5`). */
export function canDenyClaude(rule: string): boolean {
  return /claude|anthropic|opus|sonnet|haiku|fable|^[*\d.\s-]+$/iu.test(rule) || modelAliasNames("anthropic").some((name) => ruleNamesModel(rule, canonicalizeModelAlias("anthropic", name), "anthropic", false));
}

/** What a person is told at the start about managed settings that could not be read as they were meant. Undefined when there is nothing to say, or when they close everything: the start is refused then, with its reason. */
export function managedSettingsNotice(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const { failClosed, errors, sourcePath } = loadManagedSettings(env);
  if (failClosed === true || errors.length === 0) return undefined;
  return `The managed settings${sourcePath === undefined ? "" : ` (${sourcePath})`} have a value to correct: ${errors.join(" ")} Whoever manages this computer can correct it.`;
}
import { maskEchoedSpan } from "../environment-variable-name.js";

// What a rule of `tools.deny` and `tools.ask` names, here and in a permission profile.
//
// Omega's own form is a pattern, `web_fetch:*example.com*`. Many files hold rules in the form of another tool as well, `WebFetch(domain:example.com)`,
// and a rule that does nothing in silence is worse than none: whoever wrote it counts on it. So those are read too, and never for less than they name.
// One that cannot be read holds for the whole tool.

/** The tools that read a page: a rule for one of them holds for all. */
export const PAGE_TOOLS: readonly string[] = ["web_fetch", "web_fetch_many", "video_transcript", "fetch_url"];
const SHELL_TOOLS = ["shell", "terminal_exec"] as const;
export const EDIT_TOOLS = ["edit_file", "file_write", "file_delete", "file_move", "workspace_edit"] as const;
/** What shows a file, or the names in a folder. Whoever may not read a file may not put a copy of it somewhere else either. */
const READ_TOOLS = ["file_read", "edit_file", "extract_pdf", "extract_spreadsheet", "grep", "file_search", "workspace_search", "workspace_glob", "find_files", "file_list", "view_image", "file_move"] as const;

/** Omega's tools under the names that another tool gives them, and under their own without `_`. */
const OTHER_NAMES: Readonly<Record<string, readonly string[]>> = {
  webfetch: PAGE_TOOLS,
  webfetchmany: PAGE_TOOLS,
  videotranscript: PAGE_TOOLS,
  fetchurl: PAGE_TOOLS,
  websearch: ["web_search"],
  bash: SHELL_TOOLS,
  shell: SHELL_TOOLS,
  terminalexec: SHELL_TOOLS,
  powershell: SHELL_TOOLS,
  read: READ_TOOLS,
  fileread: ["file_read"],
  write: EDIT_TOOLS,
  edit: EDIT_TOOLS,
  multiedit: EDIT_TOOLS,
  notebookedit: EDIT_TOOLS,
  editfile: EDIT_TOOLS,
  filewrite: EDIT_TOOLS,
  glob: ["find_files"],
  findfiles: ["find_files"],
  grep: ["grep"],
  ls: ["file_list"],
  filelist: ["file_list"],
};

export type ToolRule =
  /** One of these patterns has to match. */
  | { readonly kind: "patterns"; readonly patterns: readonly string[]; /** The path in Omega's own form, `file_read:secrets/*`, in every way to write it. */ readonly places?: readonly string[] }
  /** Files, for these tools: one of `anywhere` matches the path as the call has it, or one of `fromTheTop` where it lies on this computer. */
  | { readonly kind: "files"; readonly tools: readonly string[]; readonly anywhere: readonly string[]; readonly fromTheTop: readonly string[] }
  /** Pages of this host and of every host under it. */
  | { readonly kind: "host"; readonly host: string }
  /** It cannot be read to its end. It means these tools; none when nobody can tell which. `instead`: a rule that Omega reads. */
  | { readonly kind: "unread"; readonly tools: readonly string[]; readonly instead?: string };

/** `Name(what)`, the form of the other tool; `Name` alone means all that the tool does. */
const OTHER_FORM = /^\s*([\p{L}_-]+)\s*(?:\((.*)\))?\s*$/su;

/** Rules are read at every step, and there are few of them. */
const readRules = new Map<string, ToolRule>();
export function readToolRule(rule: string): ToolRule {
  const known = readRules.get(rule);
  if (known !== undefined) return known;
  const read = readRuleText(rule);
  if (readRules.size >= 500) readRules.clear();
  readRules.set(rule, read);
  return read;
}

/** `mcp__shop__send_it` in the form of another tool: `send_it` of the server `shop`, which is `shop_send_it` here. `mcp__shop` is every tool of it. */
function toolOfServer(rule: string): ToolRule | undefined {
  const [, server, tool = ""] = /^\s*mcp__([^:(]+?)(?:__([^(]*))?\s*$/su.exec(rule) ?? [];
  if (server === undefined) return undefined;
  if (server.includes("*")) return { kind: "unread", tools: [], instead: "shop_*" }; // a name says of which server it is, and not that it is of one
  const [, name = "", command = ""] = /^([^:]*)(:.*)?$/su.exec(tool) ?? [];
  const named = `${server}_${name === "" ? "*" : name}`.replace(/[^\w.*-]/gu, "_"); // core's normalizeMcpToolName
  return { kind: "patterns", patterns: [rule, `${named}${command}`] };
}

function readRuleText(rule: string): ToolRule {
  const ofServer = toolOfServer(rule);
  if (ofServer !== undefined) return ofServer;
  const place = /^[^\s:]+:(.+)$/su.exec(rule.trim())?.[1];
  const asIs: ToolRule = { kind: "patterns", patterns: [rule], ...(place === undefined ? {} : { places: waysToWrite(place) }) };
  const [, name = "", inner] = OTHER_FORM.exec(rule) ?? [];
  if (name === "") {
    // `Bash(git push:*`: the end is missing.
    const begun = ownField(OTHER_NAMES, (/^\s*([\p{L}_-]+)\s*\(/u.exec(rule)?.[1] ?? "").toLowerCase().replace(/[_-]/gu, ""));
    return begun === undefined ? (hostInOwnForm(rule) ?? asIs) : { kind: "unread", tools: begun, instead: `${rule.trim()})` };
  }
  const tools = ownField(OTHER_NAMES, name.toLowerCase().replace(/[_-]/gu, ""));
  const what = inner?.trim();
  if (what === undefined)
    return tools === undefined || tools.includes(name.toLowerCase())
      ? asIs
      : { kind: "patterns", patterns: [rule, ...tools] }; // `ls` is a command and a tool of somebody else too
  if (tools === undefined) return { kind: "unread", tools: [] };
  if (what === "" || what === "*") return { kind: "patterns", patterns: tools };
  if (tools === PAGE_TOOLS) {
    const host = /^domain:/iu.test(what) ? hostName(what.slice("domain:".length)) : undefined;
    return host === undefined
      ? { kind: "unread", tools, instead: "web_fetch:*example.com*" }
      : { kind: "host", host };
  }
  // `Bash(npm publish:*)` is every line that begins so. A pattern for `shell` holds for `terminal_exec` too.
  if (tools === SHELL_TOOLS)
    return { kind: "patterns", patterns: [`shell:${what.replace(/:\*$/u, "*")}`] };
  const files = filesNamed(what);
  if (files === undefined) return { kind: "unread", tools, instead: `${tools[0]}:*name*` };
  return files === "all" ? { kind: "patterns", patterns: tools } : { kind: "files", tools, ...files };
}

/** `web_fetch:domain:example.com`: the two forms mixed. */
function hostInOwnForm(rule: string): ToolRule | undefined {
  const [, tool = "", host = ""] = /^\s*(\w+)\s*:\s*domain:(.*)$/isu.exec(rule) ?? [];
  if (!isPageTool(tool.toLowerCase())) return undefined;
  const name = hostName(host);
  return name === undefined
    ? { kind: "unread", tools: PAGE_TOOLS, instead: "web_fetch:*example.com*" }
    : { kind: "host", host: name };
}

/** The host as an address has it: small letters, and no `*.` in front, because what lies under it counts anyway. */
function hostName(written: string): string | undefined {
  const bare = written
    .trim()
    .replace(/^\*?\./u, "")
    .replace(/\.$/u, "");
  if (bare === "" || /[\s/@?#*:]/u.test(bare)) return undefined;
  try {
    return new URL(`http://${bare}/`).hostname;
  } catch {
    return undefined;
  }
}

/** The folders that a rule names can be links as well. */
function andReal(place: string): readonly string[] {
  const sure = place.slice(0, place.includes("*") ? place.lastIndexOf("/", place.indexOf("*")) : undefined);
  return sure === "" ? [place] : [place, `${slashed(realPlace(sure))}${place.slice(sure.length)}`];
}

const isFromTheTop = (place: string): boolean => /^(?:\/|[a-z]:\/)/iu.test(place);

function waysToWrite(place: string): readonly string[] {
  const text = slashed(place.trim());
  const plain = [text, withoutDetours(text)].map((one) => expandHomeSlashed(one));
  return [...new Set([text, ...plain.flatMap((one) => (isFromTheTop(one) ? andReal(one) : [one]))])];
}

/**
 * What a path in the form of the other tool names, never less than that: a sign that Omega does not know counts as `*`, and `*` goes over folders too.
 * "all": every file. Undefined for a rule that takes something out again.
 */
function filesNamed(written: string): Pick<ToolRule & { readonly kind: "files" }, "anywhere" | "fromTheTop"> | "all" | undefined {
  const text = written.trim().replaceAll("\\", "/");
  if (text.startsWith("!")) return undefined;
  const parts = withoutDetours(text).split("/").filter((part) => part !== "" && part !== ".");
  const ownUserSign = ownUserHome() !== undefined ? `~${ownUserHome()!.username}` : undefined;
  const first = parts.findIndex((part) => !["~", "$HOME", "${HOME}", "..", "**", ...(ownUserSign === undefined ? [] : [ownUserSign])].includes(part));
  let end = parts.length;
  while (end > 0 && /^\*+$/u.test(parts[end - 1] ?? "")) end -= 1;
  if (first === -1 || end <= first) return "all";
  const named = parts.slice(first, end).join("/").replaceAll("**/", "*").replace(/\[[^\]/]*\]|\{[^{}]*\}|\?/gu, "*").replace(/\*+/gu, "*");
  // `//c/work` is `C:\\work`.
  const names = /^\/\/[a-z]\//iu.test(text) ? [named, `${named.slice(0, 1)}:${named.slice(1)}`] : [named];
  const andUnder = (from: string): readonly string[] => [from, `${from}/*`, `${from}:*`];
  const homeBase = text.startsWith("~/") || text.startsWith("$HOME/") || text.startsWith("${HOME}/") ? homedir() : (ownUserSign !== undefined && text.startsWith(`${ownUserSign}/`) ? ownUserHome()!.homedir : undefined);
  const top = homeBase !== undefined ? [homeBase, realPlace(homeBase)].map((home) => `${slashed(home)}/${named}`)
    : isOnShare(text) ? [`//${named}`]
    : text.startsWith("/") ? names.map((name) => (name.includes(":") ? name : `/${name}`))
    : /^[a-z]:\//iu.test(text) ? names : [];
  return { anywhere: names.flatMap((name) => [name, `*/${name}`]).flatMap(andUnder), fromTheTop: [...new Set(top.flatMap(andReal))].flatMap(andUnder) };
}

export function isPageTool(name: string): boolean {
  return PAGE_TOOLS.includes(name);
}

/** What stands behind the tool in a rule about files: `vault/**` of `Read(vault/**)` and of `file_read:vault/**`. */
const writtenPlace = (rule: string): string => (OTHER_FORM.exec(rule)?.[2] ?? /^[^\s:]+:(.+)$/su.exec(rule.trim())?.[1] ?? "").trim();

/** Whether a rule names files for this tool of Omega's own; the whole tool does not count. */
export function isAboutFilesOf(tool: string, rule: string): boolean {
  const meant = readToolRule(rule);
  if (meant.kind === "files") return meant.tools.includes(tool);
  return meant.kind === "patterns" && meant.places !== undefined && matchesPolicyPattern(rule.slice(0, rule.indexOf(":")), tool);
}

/** Whether a rule names addresses, and not a whole tool that reads pages. */
export function isAboutAddresses(rule: string): boolean {
  const meant = readToolRule(rule);
  if (meant.kind === "host") return true;
  const end = rule.indexOf(":");
  return meant.kind === "patterns" && end > 0 && PAGE_TOOLS.some((tool) => matchesPolicyPattern(rule.slice(0, end), tool));
}

/** Whether `rule` names this file for `tool`. */
export const isFileOfRule = (rule: string, tool: string, file: CallFile): boolean =>
  evaluateManagedToolPolicy({ deny: [rule] }, tool, undefined, undefined, undefined, [], () => [file]).decision === "deny";

/** A folder or file that a rule names whole: a path, or a name that counts at any depth. */
export interface NamedPlace {
  readonly path?: string;
  readonly name?: string;
}

/** The places that a rule about files names, as far as they can be said without a pattern: `Read(./vault/**)` is the path `vault`, `Read(.env)` the name `.env`. */
export function placesNamed(rule: string): readonly NamedPlace[] {
  const isOther = OTHER_FORM.test(rule);
  const text = expandHomeSlashed(withoutDetours(writtenPlace(rule)));
  if (text === "" || text.startsWith("!")) return [];
  const isTop = isFromTheTop(text);
  const parts = text.split("/").filter((part) => part !== "" && part !== ".");
  while (/^\*+$/u.test(parts.at(-1) ?? "")) parts.pop();
  const isAnywhere = /^\*+$/u.test(parts[0] ?? "");
  while (/^\*+$/u.test(parts[0] ?? "")) parts.shift();
  const [only] = parts;
  if (only === undefined) return [];
  const isFamily = parts.length === 1 && /^[^*?[{]+\.\*$/u.test(only);
  if (!isFamily && parts.some((part) => /[*?[{]/u.test(part))) return [];
  // `Read(vault/**)` is every folder of that name, `Read(./vault/**)` and `file_read:vault/*` the one at the top.
  if (parts.length === 1 && !isTop && (isAnywhere || isFamily || (isOther && !writtenPlace(rule).startsWith("./")))) return [{ name: only }];
  if (isAnywhere || isFamily) return [];
  const written = writtenPlace(rule);
  const drive = /^[\\/]{2}[a-z][\\/]/iu.test(written) ? [{ path: `${parts[0]}:/${parts.slice(1).join("/")}` }] : [];
  const whole = `${isOnShare(written) ? "//" : text.startsWith("/") ? "/" : ""}${parts.join("/")}`;
  // `Read(/vault/**)` is written for the top of the disk and for the top of the project.
  return [...drive, { path: whole }, ...(isOther && /^\/[^/]/u.test(written) ? [{ path: parts.join("/") }] : [])];
}

/** The name of a place that {@link placesNamed} cannot say because the rule has a pattern: `*.pem` of `Read(**\/*.pem)`. */
export function patternNamed(rule: string): string | undefined {
  const written = writtenPlace(rule);
  if (written.startsWith("!") || placesNamed(rule).length > 0) return undefined;
  return withoutDetours(written).split("/").filter((part) => part !== "" && part !== "." && !/^\*+$/u.test(part)).at(-1);
}

/** As core has it (call-cannot-run.ts there). */
export interface KeptFiles {
  readonly paths: readonly string[];
  readonly names: readonly string[];
  readonly keeps: (file: string) => boolean;
  /** Whose rule keeps a file out that a message names; undefined where it is read. Without this, the company's. */
  readonly closedTo?: (file: string) => "company" | "profile" | undefined;
}
/** What the company keeps from a sandbox at `root`, for a tool of the chat that reads beside it. */
export const filesKeptFrom = (root: string | undefined): KeptFiles | undefined =>
  root === undefined ? undefined : ((globalThis as Record<symbol, unknown>)[Symbol.for("omega.tools.host-rules")] as { readonly keepsFrom?: (root: string) => KeptFiles | undefined } | undefined)?.keepsFrom?.(root);

/** Whether a refusal of the sandbox names a place that the company's rules close, and not one of Omega's own. */
export function isKeptByCompany(place: string): boolean {
  const kept = filesKeptFrom(process.cwd());
  if (kept === undefined) return false;
  const name = path.basename(place);
  return kept.names.includes(name) || kept.paths.some((one) => slashed(place) === one || slashed(place).endsWith(`/${one}`));
}

/** What the company's rules keep from every sandbox at `root`: the files that no tool may read. */
export function filesKeptBy(deny: readonly string[] | undefined, root: string): KeptFiles | undefined {
  const rules = (deny ?? []).filter((rule) => isAboutFilesOf("file_read", rule));
  if (rules.length === 0) return undefined;
  const places = rules.flatMap(placesNamed);
  const isAround = (place: string): boolean => !path.relative(path.resolve(root, place), root).startsWith("..") && path.parse(path.resolve(root, place)).root === path.parse(root).root;
  return {
    // With the open folder itself in such a place nothing would run here at all; each tool says so by itself then.
    paths: [...new Set(places.flatMap((one) => (one.path === undefined || isAround(one.path) ? [] : [one.path])))],
    names: [...new Set(places.flatMap((one) => (one.name === undefined ? [] : [one.name])))],
    keeps: (file) => rules.some((rule) => isFileOfRule(rule, "file_read", callFile(file, root)))
  };
}
export const filesKeptByCompany = (root: string, env: NodeJS.ProcessEnv): KeptFiles | undefined => filesKeptBy(loadManagedSettings(env).settings.tools?.deny, root);

/** A path of a call: as the call has it, without its detours and links, and where it lies on this computer. */
export interface CallFile {
  readonly forms: readonly string[];
  readonly tops: readonly string[];
}

/** `root`: the folder that a path of this call starts from. */
export function callFile(written: string, root: string = process.cwd()): CallFile {
  const plain = withoutDetours(written);
  const top = path.resolve(root, expandHomeInPath(plain));
  const real = realPlace(top, [root]);
  const inRoot = path.relative(realPlace(root, [root]), real);
  const byItsPlace = inRoot.startsWith("..") || path.isAbsolute(inRoot) ? real : inRoot;
  const forms = [written, plain, slashed(byItsPlace)].filter((form) => form !== "");
  const tops = [top, real].map(slashed);
  return { forms: [...new Set(forms.flatMap(asOpened))], tops: [...new Set(tops.flatMap(asOpened))] };
}

const slashed = (place: string): string => place.replaceAll("\\", "/");
/** Without `.` and `..`. Windows never leaves the share `//server/share` that way. */
const isOnShare = (place: string): boolean => process.platform === "win32" && /^[\\/]{2}(?![a-z][\\/])/iu.test(place);
const withoutDetours = (place: string): string => (isOnShare(place) ? slashed(path.win32.normalize(place)) : path.posix.normalize(slashed(place)));

/** Windows opens `.env` for `.env.` and for `.env::$DATA` too. */
function asOpened(place: string): readonly string[] {
  if (process.platform !== "win32") return [place];
  const drive = /^[a-z]:/iu.exec(place)?.[0] ?? "";
  const pieces = place.slice(drive.length).split("/").map((piece) => (/^\.+$/u.test(piece) ? piece : piece.replace(/:.*$/su, "").replace(/[. ]+$/u, "")));
  return [place, `${drive}${pieces.join("/")}`];
}

/** Where a path leads when each link on it is followed; for what is not there yet, as far as there is something. */
function realPlace(place: string, opened: readonly string[] = []): string {
  if (process.platform === "win32") {
    // Windows signs in to another computer as soon as somebody asks about a path there. Such a place goes by its words. `opened`: whose share is in use.
    const elsewhere = placeElsewhere(place, opened);
    if (elsewhere !== undefined) return elsewhere;
    if (lookupSpelling(place, opened) === undefined) return place; // `\\\\?\\UNC\\server`, without a share
  }
  const missing: string[] = [];
  for (let at = place; ; at = path.dirname(at)) {
    try {
      return path.join(realpathSync.native(at), ...missing);
    } catch {
      if (path.dirname(at) === at) return place;
      missing.unshift(path.basename(at));
    }
  }
}

const isOneOf = ({ forms, tops }: CallFile, { anywhere, fromTheTop }: ToolRule & { readonly kind: "files" }): boolean =>
  anywhere.some((pattern) => forms.some((form) => matchesPolicyPattern(pattern, form))) || fromTheTop.some((pattern) => tops.some((top) => matchesPolicyPattern(pattern, top)));

/** An address of a call, in every form that a rule can have for it. */
export interface CallAddress {
  /** As the call has it. */
  readonly shown: string;
  /** Undefined when it is no address. */
  readonly host: string | undefined;
  readonly forms: readonly string[];
}

export function callAddress(written: string): CallAddress {
  const shown = written.trim();
  let url: URL;
  try {
    url = new URL(shown);
  } catch {
    return { shown, host: undefined, forms: [shown] };
  }
  const host = url.hostname.toLowerCase().replace(/\.$/u, "");
  const { href } = url;
  const forms = [
    shown,
    href,
    href.replace(url.hostname, host),
    decoded(href),
    host,
    `${host}${url.port === "" ? "" : `:${url.port}`}${url.pathname}`,
  ];
  return {
    shown,
    host,
    forms: [...new Set(forms.flatMap((form) => [form, form.replace(/\/$/u, "")]))].filter(
      (form) => form !== "",
    ),
  };
}

function decoded(href: string): string {
  try {
    return decodeURIComponent(href);
  } catch {
    return href;
  }
}

/** Whether a rule for `host` names this address. One that nobody can read could lead anywhere, so it does. */
export function isUnderHost({ host }: CallAddress, rule: string): boolean {
  return host === undefined || host === rule || host.endsWith(`.${rule}`);
}

/** One sentence for each rule of `list` that cannot be read to its end; `effect` says what such a rule does until it is corrected, also one that names no tool Omega knows. */
export function unreadRules(
  rules: readonly string[] | undefined,
  list: string,
  effect: (tools: readonly string[]) => string,
): readonly string[] {
  return (rules ?? []).flatMap((rule) => {
    const read = readToolRule(rule);
    if (read.kind !== "unread") return [];
    const instead = read.instead === undefined ? "" : ` Omega reads for example "${read.instead}".`;
    return [
      `${list} has the rule ${JSON.stringify(rule.slice(0, 120))}, ${RULE_NOT_READ}. ${read.tools.length === 0 ? "Omega cannot tell which tools it means. " : ""}${effect(read.tools)}${instead}`,
    ];
  });
}

/**
 * What a folder, a pipe or anything else that is no file means in place of the settings file. Put there by an
 * administrator (root, on POSIX) it locks down like a file that cannot be read: the settings were meant to be there.
 * Anyone else's is no managed settings, so that nobody can lock another person out with it. The null device in its
 * place (a link to it, or a container mount over the file) is the usual way to say that there is no file.
 */
function inPlaceOfTheFile(
  filePath: string,
  st: Stats,
  options: { readonly requireRootOwnedOnPosix: boolean; readonly platform: NodeJS.Platform },
): { readonly kind: "absent" } | { readonly kind: "fail_closed"; readonly error: string } {
  const named = options.requireRootOwnedOnPosix;
  const owner = named ? 0 : administratorUid;
  if (
    options.platform === "win32" ||
    (st.isCharacterDevice() && st.rdev === statSync("/dev/null").rdev) ||
    st.uid !== owner ||
    lstatSync(filePath).uid !== owner ||
    (named && (st.mode & 0o022) !== 0)
  ) {
    return { kind: "absent" };
  }
  const what = st.isDirectory() ? "it is a folder" : st.isFIFO() ? "it is a pipe" : "it is no file";
  return {
    kind: "fail_closed",
    error: `Failed to load managed settings at "${filePath}": ${what}, where the settings file belongs; an administrator must put the file in its place, or remove it if no managed settings are wanted${named ? "; or correct or unset the environment variable that names this path" : ""}`,
  };
}

/** Opens without waiting, so a pipe in place of the file cannot hold the command, and checks what it opened. */
function readRegularFile(filePath: string, mustBeRootOwned: boolean): string {
  const fd = openSync(filePath, constants.O_RDONLY | (constants.O_NONBLOCK ?? 0));
  try {
    const opened = fstatSync(fd);
    if (!opened.isFile()) throw new Error("it is not a regular file");
    if (opened.size > MAX_MANAGED_SETTINGS_BYTES) throw new Error("it is too large");
    if (mustBeRootOwned && process.platform !== "win32" && (opened.uid !== 0 || (opened.mode & 0o022) !== 0)) {
      throw new Error("its owner or its mode changed while it was read");
    }
    return readTextFileSync(fd);
  } finally {
    closeSync(fd);
  }
}
