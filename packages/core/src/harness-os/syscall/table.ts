/**
 * `createSyscallTable` — the chokepoint for DECLARED privileged ops (P-14). Default-DENY
 * applies to what a tool DECLARES: every requirement in `annotations.permissions` must be
 * granted, or the syscall is denied. That is the whole boundary - this table cannot see
 * privilege a tool does not declare.
 *
 * ## Declaration-trust boundary (read before relying on this)
 *
 * A tool with EMPTY `annotations.permissions` is treated as non-privileged BY DECLARATION:
 * always allowed, and by default UNRECEIPTED (the ledger is a privileged-op feed;
 * `recordUnprivileged: true` adds an invocation receipt - allow, or deny for a principal with no own id - so every call is at least
 * observed - it still does not GATE anything). So enforcement honesty rests on tool metadata:
 * a tool that performs privileged work without declaring the capability bypasses BOTH the
 * check and the ledger. "Default-DENY" here means "every DECLARED requirement must be
 * granted", never "undeclared privilege is impossible".
 *
 * Reuses the EXISTING organs, inventing nothing:
 *  - the capability taxonomy: a tool's `annotations.permissions` ({@link ToolPermissionRequirement}[]);
 *  - the RBAC engine: `authorizeOmegaOperation` decides each (surface, grant) against a policy;
 *  - the hash-chained ledger: `OmegaAuditLogStore` records EVERY decision (allow AND deny), the SAME
 *    store family `authz.ts` writes operator verbs to — so both halves converge into ONE verifiable chain.
 *
 * Per syscall: the principal's granted {@link CapabilitySet} is mounted as a synthetic RBAC role and
 * merged with the base `policy` (which carries role grants like operator=`*`). For EACH requirement, for
 * EACH grant, one `authorizeOmegaOperation({ action: grant, resource: surface })` decides coverage and is
 * recorded. The syscall ALLOWS only if every required capability is granted (default-deny otherwise). A
 * tool with no requirements exercises no privilege BY DECLARATION → allow, unrecorded (see above).
 */

import type { OmegaAuditLogStore } from "../../audit-log-store.js";
import {
  authorizeOmegaOperation,
  type OmegaAccessGrant,
  type OmegaAccessPolicy,
  type OmegaAccessRole,
  type OmegaOperationAuthorization,
  type OmegaOperationRequest,
  type OmegaPrincipal
} from "../../operation-authorization.js";
import type { JsonObject, ToolPermissionRequirement } from "../../types.js";
import { SyscallDenied } from "./errors.js";
import {
  OMEGA_SYSCALL_CAPABILITY_ROLE,
  OMEGA_SYSCALL_PROTOCOL,
  type CapabilityGrantUsed,
  type CapabilitySet,
  type Syscall,
  type SyscallDecision,
  type SyscallOp,
  type SyscallTable,
  type SyscallUnmet
} from "./types.js";

export interface CreateSyscallTableOptions {
  /**
   * The base RBAC policy — role-level grants (e.g. operator holds `*` on `*`, mirroring `authz.ts`). The
   * principal's granted capability set is merged ON TOP as a synthetic role per decision. Default-deny.
   */
  readonly policy: OmegaAccessPolicy;
  /** The hash-chained audit ledger. Every syscall decision (allow AND deny) is recorded here. */
  readonly auditLog: OmegaAuditLogStore;
  /** Resolve a principal to the capability set it holds. Default-deny: an unlisted capability denies. */
  readonly grantsFor: (principal: OmegaPrincipal) => CapabilitySet;
  /** Injected clock for the decision + record timestamp. Defaults to `() => new Date().toISOString()`. */
  readonly nowIso?: () => string;
  /**
   * COMPLETENESS: when true, a tool call that declares NO capability requirements is still RECORDED to the ledger
   * as an invocation observation: an allow entry that names the principal, or a deny entry that names none when the
   * principal holds no `id` of its own. Either way the call is still allowed (non-privileged by declaration), so the
   * audit trail covers EVERY tool the agent ran; this only guarantees a receipt. Default false (lean, legacy).
   */
  readonly recordUnprivileged?: boolean;
}

/** Fixed policy for the invocation-observation record: its role grants every tool invocation (a principal with no own id is still recorded deny); only logged. */
const INVOCATION_LOG_POLICY: OmegaAccessPolicy = {
  roles: [{ role: "tool-invocation", grants: [{ resource: "tool", actions: ["invoke"] }] }],
  defaultDecision: "deny"
};

/** Construct the syscall table. Thin factory so wiring reads as composition, not construction. */
export function createSyscallTable(options: CreateSyscallTableOptions): SyscallTable {
  const nowIso = options.nowIso ?? (() => new Date().toISOString());

  return {
    async authorize(syscall: Syscall): Promise<SyscallDecision> {
      const at = nowIso();

      // A tool call with no declared capability requirements is non-privileged BY DECLARATION → always allowed.
      // With `recordUnprivileged`, we still RECORD it as an invocation observation (allow; deny for a principal with no own id) so the ledger is
      // a COMPLETE record of every tool the agent ran (not only capability-declaring ones); otherwise (lean/legacy
      // default) it is allowed and not recorded.
      if (syscall.requirements.length === 0) {
        if (options.recordUnprivileged !== true) {
          return allowDecision(syscall, at, [], [], []);
        }
        const invocation = authorizeOmegaOperation(
          { ...syscall.principal, ...ownIdOf(syscall.principal), roles: ["tool-invocation"] }, // the principal's own id, a class getter's too, never an inherited one (lead ruling 381 Q4)
          { action: "invoke", resource: "tool", resourceId: syscall.op.toolName },
          INVOCATION_LOG_POLICY,
          { at, metadata: { toolName: syscall.op.toolName, kind: "unprivileged-invocation" } }
        );
        const entry = await options.auditLog.record(invocation, { recordedAt: at });
        return allowDecision(syscall, at, [], [entry.entryId], [invocation], "non-privileged tool invocation recorded");
      }

      const capabilities = options.grantsFor(syscall.principal);
      // ONE decision path: the base policy's roles + a synthetic role carrying this principal's granted
      // capability set, with that role mounted on the principal for the authorization.
      const policy = mergePolicyWithCapabilities(options.policy, capabilities);
      const principal = withCapabilityRole(syscall.principal);

      const authorizations: OmegaOperationAuthorization[] = [];
      const auditEntryIds: string[] = [];
      const capabilityGrantsUsed: CapabilityGrantUsed[] = [];
      let unmet: SyscallUnmet | undefined;

      for (const requirement of syscall.requirements) {
        for (const grant of requirement.grants) {
          const request: OmegaOperationRequest = {
            action: grant,
            resource: requirement.surface,
            resourceId: syscall.op.toolName
          };
          const authorization = authorizeOmegaOperation(principal, request, policy, {
            at,
            metadata: syscallMetadata(syscall.op, requirement)
          });
          // Record EVERY decision (allow AND deny) to the shared hash-chained ledger before acting on it.
          const entry = await options.auditLog.record(authorization, { recordedAt: at });
          authorizations.push(authorization);
          auditEntryIds.push(entry.entryId);
          if (authorization.decision === "allow") {
            capabilityGrantsUsed.push({
              surface: requirement.surface,
              grant,
              requirementId: requirement.id,
              ...(authorization.matchedRole !== undefined ? { matchedRole: authorization.matchedRole } : {})
            });
          } else if (unmet === undefined) {
            unmet = { requirement, grant };
          }
        }
      }

      if (unmet !== undefined) {
        return {
          protocol: OMEGA_SYSCALL_PROTOCOL,
          decision: "deny",
          reason:
            `capability '${unmet.grant}' on surface '${unmet.requirement.surface}' ` +
            `(requirement '${unmet.requirement.id}') is not granted to principal '${syscall.principal.id}'.`,
          at,
          op: syscall.op,
          principalId: syscall.principal.id,
          capabilityGrantsUsed,
          unmet,
          auditEntryIds,
          authorizations
        };
      }
      return allowDecision(
        syscall,
        at,
        capabilityGrantsUsed,
        auditEntryIds,
        authorizations,
        `all ${capabilityGrantsUsed.length} required ` +
          `${capabilityGrantsUsed.length === 1 ? "capability is" : "capabilities are"} granted.`
      );
    }
  };
}

/**
 * Authorize a syscall and THROW {@link SyscallDenied} on deny (the enforcement guard the runtime tool loop
 * wraps a tool call with). An allow returns the receipt. Every decision is still recorded by `authorize`.
 */
export async function authorizeSyscallOrThrow(table: SyscallTable, syscall: Syscall): Promise<SyscallDecision> {
  const decision = await table.authorize(syscall);
  if (decision.decision === "deny") {
    throw new SyscallDenied(decision);
  }
  return decision;
}

/** Map a {@link CapabilitySet} to RBAC grants: `full` → `*` on `*`; else one grant per surface. */
export function capabilitySetToGrants(set: CapabilitySet): OmegaAccessGrant[] {
  if (set.full) {
    return [{ resource: "*", actions: ["*"] }];
  }
  return set.capabilities.map((capability) => ({
    resource: capability.surface,
    actions: [...capability.grants]
  }));
}

// ---------------------------------------------------------------------------
// Helpers
// ---------------------------------------------------------------------------

function allowDecision(
  syscall: Syscall,
  at: string,
  capabilityGrantsUsed: readonly CapabilityGrantUsed[],
  auditEntryIds: readonly string[],
  authorizations: readonly OmegaOperationAuthorization[],
  reason = "no privileged capabilities required"
): SyscallDecision {
  return {
    protocol: OMEGA_SYSCALL_PROTOCOL,
    decision: "allow",
    reason,
    at,
    op: syscall.op,
    principalId: syscall.principal.id,
    capabilityGrantsUsed,
    auditEntryIds,
    authorizations
  };
}

/** Merge the base policy with a synthetic role carrying the principal's granted capabilities. */
function mergePolicyWithCapabilities(base: OmegaAccessPolicy, capabilities: CapabilitySet): OmegaAccessPolicy {
  const capabilityRole: OmegaAccessRole = {
    role: OMEGA_SYSCALL_CAPABILITY_ROLE,
    grants: capabilitySetToGrants(capabilities)
  };
  return {
    roles: [...(heldItems(ownField(base, "roles")) as readonly OmegaAccessRole[]), capabilityRole], // the base policy's own roles, only the indices it holds (a hole is not copied in); none throws, as before (PPOLL-GRANTS-c repair, outside the 162; holes: lead ruling 387)
    defaultDecision: policyDefaultDecision(base) ?? "deny" // the base policy's own; inherited: deny; only a Proxy's get trap's: authorizeOmegaOperation's TypeError (PPOLL-GRANTS-c re-check; rule R: lead ruling 387 Q-A)
  };
}

/** Mount the capability role on the principal (idempotent) so the merged policy's grant is reachable. */
function withCapabilityRole(principal: OmegaPrincipal): OmegaPrincipal {
  if ((heldItems(ownField(principal, "roles")) as readonly string[]).includes(OMEGA_SYSCALL_CAPABILITY_ROLE)) { // the principal's own roles, a hole none; none throws, as before (PPOLL-GRANTS-c repair, outside the 162; holes: lead ruling 387)
    return principal;
  }
  return { ...principal, ...ownIdOf(principal), roles: [...(heldItems(ownField(principal, "roles")) as readonly string[]), OMEGA_SYSCALL_CAPABILITY_ROLE] }; // the principal's own id, a class getter's too, never an inherited one (lead ruling 381 Q4)
}

/** The audit metadata stamped on each capability decision (never a secret value). */
function syscallMetadata(op: SyscallOp, requirement: ToolPermissionRequirement): JsonObject {
  return {
    source: "omega-os-syscall",
    toolName: op.toolName,
    callId: op.callId,
    ...(op.taskId !== undefined ? { taskId: op.taskId } : {}),
    ...(op.agentId !== undefined ? { agentId: op.agentId } : {}),
    requirementId: requirement.id,
    requirementLabel: requirement.label
  };
}

// PPOLL-GRANTS-c (re-check, outside the 162, and its repair): the base policy's roles and default decision and the principal's
// roles, read as declared. Kept at the end of the file so the lines above, which the docs cite, do not move.
import { ownField } from "../../own-fields.js";
// PPOLL-AUTHZ-DEFAULT fold (lead ruling 387 Q-A and Q-B): the base policy's defaultDecision through operation-authorization's
// own reader (rule R: one only a Proxy's get trap answers throws the same TypeError authorizeOmegaOperation throws), and the
// base policy's and the principal's roles copied only from the indices they hold, and the principal's own id kept on its
// copies, the capability role's and the unprivileged invocation's (lead ruling 381 Q4). access-policy-reads.ts is internal.
import { heldItems, ownPrincipalId, policyDefaultDecision } from "../../access-policy-reads.js";

/** The principal's own id as an object to spread: a class getter's id survives the copy, and an inherited one is not copied. */
function ownIdOf(principal: OmegaPrincipal): { readonly id?: string } {
  const id = ownPrincipalId(principal);
  return id === undefined ? {} : { id };
}
