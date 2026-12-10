// Governance wiring — one concern: profile GovernanceConfig → the runtime's control-plane options.
//
// The one non-negotiable (audited): the runtime AUTO-DENIES every risk≥high tool when no approveTool
// handler is configured (runtime.ts:2229-2234). An unattended bench without an explicit handler would
// silently measure the approval gate instead of the agent — so `buildGovernance` ALWAYS returns a
// handler, and the profile chooses its posture ("auto-approve" = full tool power, every decision still
// traced; "deny-high" = the safety-ablation arm).
//
// Syscall audit wires table AND principal together: the runtime's authorize path only fires when both
// are set (runtime.ts:1270) — exposing them separately would invite a silent no-op configuration.

import { join } from "node:path";
import {
  FileOmegaAuditLogStore,
  InMemoryOmegaAuditLogStore,
  capabilitiesFromAllowedTools, countsAsReadOnlyTool,
  createDefaultDenyPreActionAuthorizer,
  createSyscallTable,
  type OmegaPreActionAuthorizer,
  type OmegaPrincipal,
  type OmegaSpendBudgetPolicy,
  type SyscallTable,
  type ToolApprovalHandler,
  type ToolDefinition
} from "@omega/core";
import type { GovernanceConfig } from "./profiles.js";

/** The control-plane slice of OmegaRuntimeOptions the composer spreads in. */
export interface GovernanceWiring {
  readonly approveTool: ToolApprovalHandler;
  readonly spendBudget?: OmegaSpendBudgetPolicy;
  readonly preActionAuthorizer?: OmegaPreActionAuthorizer;
  readonly syscallTable?: SyscallTable;
  readonly syscallPrincipal?: OmegaPrincipal;
}

export interface BuildGovernanceOptions {
  readonly config: GovernanceConfig;
  /** Profile id, stamped as the principal/reviewer identity on decisions. */
  readonly profileId: string;
  /** The task's tool set — capability grants derive from the permissions these tools declare. */
  readonly tools: readonly ToolDefinition[];
  /**
   * Directory for the durable syscall ledger (`syscall-audit.json`, one JSON document); absent ⇒ in-memory
   * (tests). Keep it OUTSIDE the agent's sandbox root: a ledger the agent's file tools can write is one it
   * can replace with an empty chain that still verifies. `createHarnessAgent` passes the sibling
   * `<workdir>.audit/`. That keeps it out of reach of the file tools only: shell commands in a local
   * sandbox without `confineShell` still see the whole host filesystem.
   */
  readonly auditDir?: string;
  /**
   * Override the approve/deny decision itself (e.g. an interactive UI confirm flow). When present,
   * `config.approval` is ignored for the decision but spendBudget/preActionAuthorizer/syscallTable
   * still build normally — an unattended bench passes nothing and gets the synthetic posture below.
   */
  readonly approveTool?: ToolApprovalHandler;
}

export function buildGovernance(options: BuildGovernanceOptions): GovernanceWiring {
  const { config, profileId, tools } = options;

  const approveTool: ToolApprovalHandler =
    harnessApprover(options) ?? // the caller's own approver only, never Object.prototype's (PPOLL-RUNTIME-OPTS-b)
    (config.approval === "auto-approve"
      ? async (request) => ({
          approved: true,
          reason: `agent-harness unattended run: auto-approved ${request.toolName}`,
          reviewerId: `harness:${profileId}`
        })
      : async (request) => ({
          approved: false,
          reason: `profile ${profileId} denies risk-gated tools (${request.toolName})`,
          reviewerId: `harness:${profileId}`
        }));

  // A token-only ceiling still needs prices: the spend ledger prices every paid attempt, even under a
  // token-only policy, and refuses a paid (or undeclared-billing) provider that has no positive
  // price-table entry before dispatch. Pass createHarnessAgent's `modelPriceTable`, or use a provider
  // that declares billing: "free".
  const spendBudget: OmegaSpendBudgetPolicy | undefined =
    config.spendBudget !== undefined
      ? {
          ...(config.spendBudget.maxRunTokens !== undefined ? { maxRunTokens: config.spendBudget.maxRunTokens } : {}),
          ...(config.spendBudget.maxRunUsd !== undefined ? { maxRunUsd: config.spendBudget.maxRunUsd } : {}),
          mode: "block"
        }
      : undefined;

  const preActionAuthorizer = config.preActionDeny
    ? createDefaultDenyPreActionAuthorizer({
        trustedTools: tools.filter((tool) => countsAsReadOnlyTool(tool)).map((tool) => tool.name) // a read-only claim counts only from its source
      })
    : undefined;

  let syscallTable: SyscallTable | undefined;
  let syscallPrincipal: OmegaPrincipal | undefined;
  if (config.syscallAudit) {
    const auditLog =
      options.auditDir !== undefined
        ? new FileOmegaAuditLogStore(join(options.auditDir, "syscall-audit.json"))
        : new InMemoryOmegaAuditLogStore();
    syscallTable = createSyscallTable({
      policy: { roles: [] }, // no ambient role grants — everything flows from the toolkit's declared permissions
      auditLog,
      grantsFor: () => capabilitiesFromAllowedTools(tools)
    });
    syscallPrincipal = { id: `harness:${profileId}`, roles: [] };
  }

  return {
    approveTool,
    ...(spendBudget !== undefined ? { spendBudget } : {}),
    ...(preActionAuthorizer !== undefined ? { preActionAuthorizer } : {}),
    ...(syscallTable !== undefined && syscallPrincipal !== undefined ? { syscallTable, syscallPrincipal } : {})
  };
}

// PPOLL-RUNTIME-OPTS-b: the harness's copy of the runtime's approver, read as the runtime reads its
// own (core's own-fields.ts `ownField`, which this package does not copy): the options' own property, or one their own
// class or base object holds, from its property descriptor (a data property's value, or its getter run once with the
// options as `this`), never `Object.prototype`'s (this realm's or a `vm` context's), and never a Proxy's `get` trap's
// answer. Absent, the profile's posture decides, so absent only narrows to what the profile allows. Before,
// `options.approveTool` took `Object.prototype.approveTool` for options with none, which replaced the profile's posture
// (a `deny-high` profile then approved every risk-gated call). At the end so that no line above it moves.
const capturedHasOwn = Object.hasOwn;
const capturedPrototypeOf = Object.getPrototypeOf;
const capturedOwnDescriptor = Object.getOwnPropertyDescriptor;
const capturedApply = Reflect.apply;
const realmObjectPrototype = Object.prototype;

/** Whether `holder` is an `Object.prototype`: this realm's, or a `vm` context's (no prototype, the Object.prototype methods its own). */
function isObjectPrototype(holder: object): boolean {
  return holder === realmObjectPrototype
    || (capturedPrototypeOf(holder) === null && capturedHasOwn(holder, "isPrototypeOf") && capturedHasOwn(holder, "propertyIsEnumerable")
      && capturedHasOwn(holder, "__lookupGetter__"));
}

/** `options.approveTool` as the options hold it, themselves or through their own class or base object, or `undefined`. */
function harnessApprover(options: BuildGovernanceOptions): ToolApprovalHandler | undefined {
  for (let holder: object | null = options; holder !== null; holder = capturedPrototypeOf(holder) as object | null) {
    if (holder !== options && isObjectPrototype(holder)) return undefined;
    const descriptor = capturedOwnDescriptor(holder, "approveTool");
    if (descriptor === undefined) continue;
    if (capturedHasOwn(descriptor, "value")) return descriptor.value as ToolApprovalHandler | undefined;
    return descriptor.get === undefined ? undefined : capturedApply(descriptor.get, options, []) as ToolApprovalHandler | undefined;
  }
  return undefined;
}
