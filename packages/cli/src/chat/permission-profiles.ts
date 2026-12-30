import { randomUUID } from "node:crypto";
/**
 * Reusable named permission profiles for Omega CLI & TUI.
 *
 * Precedence: Managed profiles > Project profiles (trusted workspace only) > User profiles > Built-in profiles.
 * Managed policy mode locks and managed tool/sandbox restrictions ALWAYS remain enforced on top of any profile.
 */
import { mkdirSync, writeFileSync } from "node:fs";
import os from "node:os";
import path from "node:path";
import type { SandboxNetworkPolicy } from "@omega/core";
import { ownField } from "../own-fields.js";
import { directoryTrustAllowsRelaxations } from "./directory-trust.js";
import {
  checkManagedModePolicy,
  loadManagedSettings,
  normalizeSandboxNetworkPolicy,
  type ManagedSettings,
  type ManagedToolPolicy,
} from "./managed-settings.js";
import type { ChatPermissionMode } from "./operator-state.js";
import type { SandboxShellConfinementMode } from "@omega/core";

export interface PermissionProfile {
  readonly name: string;
  readonly description: string;
  readonly source: "builtin" | "user" | "project" | "managed";
  readonly mode: ChatPermissionMode;
  readonly sandboxNetwork?: SandboxNetworkPolicy;
  readonly egressAllowlist?: readonly string[];
  readonly confineShell?: SandboxShellConfinementMode;
  readonly tools?: ManagedToolPolicy;
}

const BUILTIN_PROFILES: readonly PermissionProfile[] = Object.freeze([
  {
    name: "readonly",
    description: "Plan mode: reads and proposes, refuses edits and shell changes; the shell has no network (web fetches still ask).",
    source: "builtin",
    mode: "plan",
    sandboxNetwork: "none",
  },
  {
    name: "safe-dev",
    description:
      "Interactive approval for edits and commands with workspace-confined shell writes.",
    source: "builtin",
    mode: "default",
  },
  {
    name: "auto-edit",
    description:
      "Auto-approve in-workspace file edits while prompting for shell commands and destructive actions.",
    source: "builtin",
    mode: "auto-edit",
  },
  {
    name: "full-access",
    description:
      "Auto-approve tool calls except interactive rm deletes (blocked if managed bypass lock is active).",
    source: "builtin",
    mode: "full-access",
  },
  {
    name: "ci-strict",
    description: "Asks before every mutating tool; the shell has no network (web fetches still ask).",
    source: "builtin",
    mode: "default",
    sandboxNetwork: "none",
  },
]);

const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);

function omegaHomeDir(env: NodeJS.ProcessEnv = process.env): string {
  const override = ownField(env, "OMEGA_HOME")?.trim();
  if (override !== undefined && override.length > 0) return path.resolve(override);
  const home = ownField(env, "HOME")?.trim() || os.homedir();
  return path.join(home, ".omega");
}

export function userPermissionProfilesPath(env: NodeJS.ProcessEnv = process.env): string {
  return path.join(omegaHomeDir(env), "permission-profiles.json");
}

export function projectPermissionProfilesPath(workspaceRoot: string): string {
  return path.join(path.resolve(workspaceRoot), ".omega", "permission-profiles.json");
}

function readProfilesFile(
  filePath: string,
  source: "user" | "project",
  most?: number,
): PermissionProfile[] {
  try {
    const raw = readPlainTextSync(filePath, most);
    const parsed: unknown = JSON.parse(raw, (key, value: unknown) =>
      FORBIDDEN_KEYS.has(key) ? undefined : value,
    );
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return [];
    const rootObj = parsed as Record<string, unknown>;
    const container = ownField(rootObj, "profiles");
    const map =
      container !== null && typeof container === "object" && !Array.isArray(container)
        ? (container as Record<string, unknown>)
        : rootObj;
    const out: PermissionProfile[] = [];
    for (const name of Object.keys(map)) {
      const entry = ownField(map, name);
      if (entry === null || typeof entry !== "object" || Array.isArray(entry)) continue;
      const obj = entry as Record<string, unknown>;
      const rawMode = ownField(obj, "mode");
      if (
        rawMode !== "default" &&
        rawMode !== "auto-edit" &&
        rawMode !== "plan" &&
        rawMode !== "full-access"
      )
        continue;
      const rawDesc = ownField(obj, "description");
      const description =
        typeof rawDesc === "string" && rawDesc.trim().length > 0
          ? rawDesc.trim()
          : `${source} permission profile`;
      const rawNet = ownField(obj, "sandboxNetwork");
      const sandboxNetwork =
        typeof rawNet === "string" ? normalizeSandboxNetworkPolicy(rawNet) : undefined;
      const rawAllowlist = ownField(obj, "egressAllowlist");
      const egressAllowlist = Array.isArray(rawAllowlist)
        ? rawAllowlist.filter((x): x is string => typeof x === "string" && x.trim().length > 0)
        : undefined;
      const rawTools = ownField(obj, "tools");
      let tools: ManagedToolPolicy | undefined;
      if (rawTools !== null && typeof rawTools === "object" && !Array.isArray(rawTools)) {
        const tObj = rawTools as Record<string, unknown>;
        const allow = Array.isArray(ownField(tObj, "allow"))
          ? (ownField(tObj, "allow") as unknown[]).filter((x): x is string => typeof x === "string")
          : undefined;
        const deny = Array.isArray(ownField(tObj, "deny"))
          ? (ownField(tObj, "deny") as unknown[]).filter((x): x is string => typeof x === "string")
          : undefined;
        const ask = Array.isArray(ownField(tObj, "ask"))
          ? (ownField(tObj, "ask") as unknown[]).filter((x): x is string => typeof x === "string")
          : undefined;
        tools = {
          ...(allow !== undefined ? { allow } : {}),
          ...(deny !== undefined ? { deny } : {}),
          ...(ask !== undefined ? { ask } : {}),
        };
      }
      out.push({
        name,
        description,
        source,
        mode: rawMode,
        ...(sandboxNetwork !== undefined ? { sandboxNetwork } : {}),
        ...(egressAllowlist !== undefined ? { egressAllowlist } : {}),
        ...(tools !== undefined ? { tools } : {}),
      });
    }
    return out;
  } catch {
    return [];
  }
}

/** The profiles in the project's own file, whether the folder is trusted or not. A file that cannot be read has none. */
export function projectPermissionProfiles(
  workspaceRoot: string,
  most?: number,
): readonly PermissionProfile[] {
  return readProfilesFile(projectPermissionProfilesPath(workspaceRoot), "project", most);
}

/** List all available permission profiles merged in precedence order (managed > project > user > builtin). */
export function listPermissionProfiles(
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  managedOverride?: ManagedSettings,
): readonly PermissionProfile[] {
  const byName = new Map<string, PermissionProfile>();
  for (const p of BUILTIN_PROFILES) byName.set(p.name, p);
  for (const p of readProfilesFile(userPermissionProfilesPath(env), "user")) byName.set(p.name, p);
  if (directoryTrustAllowsRelaxations({ workspaceRoot, env })) {
    for (const p of readProfilesFile(projectPermissionProfilesPath(workspaceRoot), "project"))
      byName.set(p.name, p);
  }
  const managed = managedOverride ?? loadManagedSettings(env).settings;
  if (managed.permissionProfiles !== undefined) {
    for (const name of Object.keys(managed.permissionProfiles)) {
      const spec = ownField(managed.permissionProfiles, name);
      if (spec === undefined) continue;
      byName.set(name, {
        name,
        description: spec.description ?? "Managed enterprise permission profile",
        source: "managed",
        mode: spec.mode,
        ...(spec.sandboxNetwork !== undefined ? { sandboxNetwork: spec.sandboxNetwork } : {}),
        ...(spec.egressAllowlist !== undefined ? { egressAllowlist: spec.egressAllowlist } : {}),
        ...(spec.tools !== undefined ? { tools: spec.tools } : {}),
      });
    }
  }
  return [...byName.values()].sort((a, b) => (a.name < b.name ? -1 : 1));
}

export type ResolvePermissionProfileResult =
  | { readonly ok: true; readonly profile: PermissionProfile }
  /** `unknown`: no profile has the name. */
  | { readonly ok: false; readonly reason: string; readonly unknown?: true };

/** Resolve a named profile and verify it does not violate managed mode locks. */
export function resolvePermissionProfile(
  name: string,
  workspaceRoot: string,
  env: NodeJS.ProcessEnv = process.env,
  managedOverride?: ManagedSettings,
): ResolvePermissionProfileResult {
  const trimmed = name.trim();
  if (trimmed.length === 0) {
    return { ok: false, reason: "Permission profile name cannot be empty." };
  }
  const managed = managedOverride ?? loadManagedSettings(env).settings;
  const profiles = listPermissionProfiles(workspaceRoot, env, managed);
  const found = profiles.find((p) => p.name === trimmed);
  if (found === undefined) {
    return {
      ok: false,
      // A project's file names its own profiles: a name cannot add a line, or move the cursor.
      reason: printableLine(
        `Unknown permission profile "${trimmed}". Available profiles: ${profiles.map((p) => p.name).join(", ")}.`,
      ),
      unknown: true,
    };
  }
  const modeCheck = checkManagedModePolicy(managed, found.mode);
  if (!modeCheck.allowed) {
    return {
      ok: false,
      reason: printableLine(
        `Permission profile "${found.name}" cannot be activated: ${modeCheck.reason}`,
      ),
    };
  }
  return { ok: true, profile: found };
}

/** Save or update a user-scoped permission profile atomically (mode 0600). */
export function saveUserPermissionProfile(
  profile: Omit<PermissionProfile, "source">,
  env: NodeJS.ProcessEnv = process.env,
): string {
  const filePath = userPermissionProfilesPath(env);
  mkdirSync(path.dirname(filePath), { recursive: true, mode: 0o700 });
  const existing = readProfilesFile(filePath, "user");
  const profiles: Record<string, Omit<PermissionProfile, "name" | "source">> = Object.create(
    null,
  ) as Record<string, Omit<PermissionProfile, "name" | "source">>;
  for (const item of existing) {
    profiles[item.name] = {
      description: item.description,
      mode: item.mode,
      ...(item.sandboxNetwork !== undefined ? { sandboxNetwork: item.sandboxNetwork } : {}),
      ...(item.egressAllowlist !== undefined ? { egressAllowlist: item.egressAllowlist } : {}),
      ...(item.tools !== undefined ? { tools: item.tools } : {}),
    };
  }
  profiles[profile.name] = {
    description: profile.description,
    mode: profile.mode,
    ...(profile.sandboxNetwork !== undefined ? { sandboxNetwork: profile.sandboxNetwork } : {}),
    ...(profile.egressAllowlist !== undefined ? { egressAllowlist: profile.egressAllowlist } : {}),
    ...(profile.tools !== undefined ? { tools: profile.tools } : {}),
  };
  const tmpPath = `${filePath}.${process.pid}.${randomUUID()}.tmp`;
  writeFileSync(tmpPath, `${JSON.stringify({ profiles }, null, 2)}\n`, {
    encoding: "utf8",
    mode: 0o600,
  });
  replaceFileOnDiskSync(tmpPath, filePath);
  return filePath;
}
// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { replaceFileOnDiskSync } from "../replace-file.js";
import { readPlainTextSync } from "../plain-file.js";
import { readTextFileSync } from "../json-file.js";
import { printableLine } from "./terminal-text-sanitizer.js";
