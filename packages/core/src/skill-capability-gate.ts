import type { OmegaPreActionAuthorizationInput, OmegaPreActionAuthorizer, OmegaPreActionDecision } from "./pre-action-authorization.js";
import type { ToolDefinition, ToolPermissionRequirement } from "./types.js";

/**
 * Enforcement of a skill permission manifest's `allowExec` and `allowNetwork` (both default false).
 *
 * The manifest's `allowedTools` is a list of names; these two flags are about what a listed tool
 * DOES. The runtime hands the authorizer the tool's definition, so the gate reads what the tool
 * declares in `annotations.permissions`:
 *
 * - exec: a permission whose `grants` include `"execute"`, or whose `surface` is `"terminal"`,
 *   `"shell-session"` or `"process"`;
 * - network: a permission whose `grants` include `"network"`, or whose `surface` or `scope` is
 *   `"network"`.
 *
 * A tool that declares neither, or a call that reaches the authorizer without its definition, is
 * decided on its name alone. A declaration the gate cannot read (a `permissions` that is not a list,
 * or an entry that is not an object or has no `grants` list, as annotations built from JSON can be)
 * counts as declaring both exec and network: fail-closed, a deny rather than a thrown error.
 * `openWorld` is descriptive and not read. `memoryScopes` is applied to the agent's memory policy
 * by `memoryPolicyLeasedToSkills` (skill-artifact.ts), not here.
 */
export interface SkillToolCapabilityNeeds {
  readonly exec: boolean;
  readonly network: boolean;
}

const EXEC_SURFACES: ReadonlySet<string> = new Set(["terminal", "shell-session", "process"]);

function needsExec(permission: ToolPermissionRequirement): boolean {
  return (fieldOf(permission, "grants") as ToolPermissionRequirement["grants"]).includes("execute") || execSurface(fieldOf(permission, "surface")); // as declared (PPOLL-GRANTS)
}

function needsNetwork(permission: ToolPermissionRequirement): boolean {
  return (fieldOf(permission, "grants") as ToolPermissionRequirement["grants"]).includes("network") || isOrUndetermined(fieldOf(permission, "surface"), "network") || isOrUndetermined(fieldOf(permission, "scope"), "network");
}

/** True when `annotations.permissions` is absent or a list of entries that each carry a `grants` list. */
function permissionsReadable(tool: ToolDefinition | undefined): boolean {
  const permissions: unknown = toolAnnotation(tool, "permissions"); // as declared; undetermined: not readable (PPOLL-GRANTS)
  return permissions === undefined || (Array.isArray(permissions) && permissions.every((permission: unknown) =>
    typeof permission === "object" && permission !== null && Array.isArray(fieldOf(permission, "grants"))));
}

/**
 * What a tool's declared permissions need from a skill manifest. A declaration it cannot read needs
 * both exec and network (fail-closed).
 */
export function skillToolCapabilityNeeds(tool: ToolDefinition | undefined): SkillToolCapabilityNeeds {
  if (!permissionsReadable(tool)) return { exec: true, network: true };
  const permissions = toolAnnotation(tool, "permissions") ?? []; if (permissions === UNDETERMINED) return { exec: true, network: true };
  return {
    exec: permissions.some(needsExec),
    network: permissions.some(needsNetwork)
  };
}

/** The exec/network grants a verified skill set gives each tool it lists. */
export type SkillToolGrants = ReadonlyMap<string, SkillToolCapabilityNeeds>;

/**
 * A default-deny authorizer over `grants`: a tool runs only if a verified skill lists it, and only
 * when that listing grants every exec/network surface the tool declares. Fail-closed.
 */
export function createSkillCapabilityAuthorizer(grants: SkillToolGrants, subject: string): OmegaPreActionAuthorizer {
  return {
    authorize(input: OmegaPreActionAuthorizationInput): OmegaPreActionDecision {
      const granted = grants.get(input.toolName);
      if (granted === undefined) {
        return { allowed: false, reason: `default-deny: '${input.toolName}' is not trusted and no allow lease granted it` };
      }
      const tool = fieldOf(input, "tool") as ToolDefinition | undefined | Undetermined, needs = tool === UNDETERMINED ? { exec: true, network: true } : skillToolCapabilityNeeds(tool); // as declared (PPOLL-GRANTS)
      if ((tool === UNDETERMINED || !permissionsReadable(tool)) && !(listingGrants(granted, "exec") && listingGrants(granted, "network"))) {
        return { allowed: false, reason: `${subject}: '${input.toolName}' has annotations.permissions the gate cannot read (each entry needs a grants list), so it counts as exec and network; denied unless the skill's permission manifest sets allowExec and allowNetwork` };
      }
      if (needs.exec && !listingGrants(granted, "exec")) {
        return { allowed: false, reason: `${subject}: '${input.toolName}' declares exec permissions, but the skill's permission manifest does not set allowExec` };
      }
      if (needs.network && !listingGrants(granted, "network")) {
        return { allowed: false, reason: `${subject}: '${input.toolName}' declares network permissions, but the skill's permission manifest does not set allowNetwork` };
      }
      return { allowed: true, reason: "trusted tool", leaseId: `lease:${input.toolName}:${input.toolCallId}` };
    }
  };
}

// PPOLL-GRANTS: a tool's permissions, the call's tool and a listing's grants read as declared: what the object holds
// itself, through its class or base object, or as a Proxy answers, never an Object.prototype's
// (tool-annotation-reads.ts). At the end so that no line above it moves.

import { fieldOf, isOrUndetermined, toolAnnotation, UNDETERMINED, type Undetermined } from "./tool-annotation-reads.js";

/** Whether a surface read is an exec surface; an undetermined one may be. */
function execSurface(read: unknown): boolean {
  return read === UNDETERMINED || EXEC_SURFACES.has(read as string);
}

/** Whether a skill listing grants `surface` (as `granted[surface]` reads it): a listing's undetermined grant does not. */
function listingGrants(granted: SkillToolCapabilityNeeds, surface: keyof SkillToolCapabilityNeeds): boolean {
  const value = fieldOf(granted, surface);
  return value !== UNDETERMINED && Boolean(value);
}
