// Who decides an `omega workflow approve` (known issue #50). The approver is the CLI user: the OS user (localUserName:
// the account name, else USER or USERNAME) and, when set, the name in OMEGA_APPROVER. `--approver` can only pick one of
// those two; it cannot record anyone else. An approval step whose config names `approvers` refuses a CLI user not on
// the list. Every refusal happens before the run is claimed, so the stored run is left as it was, and its message
// names a reason code and no identity.
//
// This is a local identity check, not authentication: OMEGA_APPROVER is a name the user sets, and anyone who can write
// the run store file can still edit the decision in it.

import type { AgentWorkflow, JsonObject } from "@omega/core";
import { ownField } from "./own-fields.js";
import { localUserName } from "./workflow-resume-claim.js";

/** The variable that names a configured approver identity, used beside the OS user. */
export const APPROVER_IDENTITY_VARIABLE = "OMEGA_APPROVER";

/** Why `omega workflow approve` refused a decision. */
export type WorkflowApproverRefusalCode =
  | "approver_not_cli_identity"
  | "approver_not_listed"
  | "approver_identity_unknown"
  | "approvers_invalid"
  | "approvers_unresolved";

const REFUSAL_TEXT: Readonly<Record<WorkflowApproverRefusalCode, string>> = {
  approver_not_cli_identity: "--approver must name this CLI user (the OS user, or OMEGA_APPROVER when set); it cannot record another identity.",
  approver_not_listed: "this CLI user (the OS user, or OMEGA_APPROVER when set) is not one of the approval step's approvers.",
  approver_identity_unknown: "the approval step names approvers, and this CLI user has no name (no OS account name, USER, USERNAME or OMEGA_APPROVER).",
  approvers_invalid: "the approval step's approvers is not a non-empty list of names.",
  approvers_unresolved: "the approval key answers no single step of the stored workflow, and a step it could answer names approvers."
};

/** A decision `omega workflow approve` refused; nothing was claimed or saved. The message names no identity. */
export class WorkflowApproverRefusedError extends Error {
  constructor(readonly code: WorkflowApproverRefusalCode) {
    super(`Workflow approval refused (${code}): ${REFUSAL_TEXT[code]}`);
    this.name = "WorkflowApproverRefusedError";
  }
}

/** The approver an `omega workflow approve` decision records. */
export interface WorkflowCliApprover {
  /** Who decided: one of the CLI user's identities; absent only when it has none and the step names no approvers. */
  readonly approvedBy?: string;
  /** The fields the decision carries: `approvedBy`, and `metadata.osUser` when `approvedBy` is not the OS user. */
  readonly decision: JsonObject;
}

/**
 * The CLI user's approver for approval `approvalId` of `workflow`, or a WorkflowApproverRefusedError. `requested` is
 * the `--approver` value: it may only narrow the choice to one of the CLI user's own identities.
 */
export function workflowApproverForCli(input: {
  readonly workflow: AgentWorkflow;
  readonly approvalId: string;
  readonly requested?: string | undefined;
  readonly env?: NodeJS.ProcessEnv;
}): WorkflowCliApprover {
  const env = input.env ?? process.env;
  const osUser = localUserName(env);
  const configured = env[APPROVER_IDENTITY_VARIABLE]?.trim();
  const identities = [...new Set([configured, osUser].filter((name): name is string => name !== undefined && name.length > 0))];
  if (input.requested !== undefined && !identities.includes(input.requested)) {
    throw new WorkflowApproverRefusedError("approver_not_cli_identity");
  }
  const allowed = stepApprovers(input.workflow, input.approvalId);
  const candidates = input.requested !== undefined ? [input.requested] : identities;
  let approvedBy: string | undefined;
  if (allowed !== undefined) {
    if (identities.length === 0) throw new WorkflowApproverRefusedError("approver_identity_unknown");
    approvedBy = candidates.find((name) => allowed.includes(name));
    if (approvedBy === undefined) throw new WorkflowApproverRefusedError("approver_not_listed");
  } else {
    approvedBy = candidates[0];
  }
  if (approvedBy === undefined) return { decision: {} };
  return {
    approvedBy,
    decision: { approvedBy, ...(osUser !== undefined && osUser !== approvedBy ? { metadata: { osUser } } : {}) }
  };
}

const MAX_DEPTH = 32;

/** A handoff route's approval: the agent step reads `handoff:<edge id>`, and it has no `approvers`. */
const HANDOFF_ROUTE = Symbol("handoff route");

/**
 * The approvers of the step `approvalId` answers, or undefined when it names none. A list that is not a non-empty
 * array of non-blank names is refused. So is a key that answers no step, in a workflow where some approval step
 * names approvers, and a key that more than one step reads, where any of them names approvers.
 */
function stepApprovers(workflow: AgentWorkflow, approvalId: string): readonly string[] | undefined {
  const gates = approvalGatesFor(workflow, approvalId, 0);
  if (gates.length === 0) {
    if (namesApprovers(workflow, 0)) throw new WorkflowApproverRefusedError("approvers_unresolved");
    return undefined;
  }
  const listed = gates.filter((gate) => gate !== HANDOFF_ROUTE && rawApprovers(gate) !== undefined);
  if (listed.length === 0) return undefined;
  if (gates.length > 1) throw new WorkflowApproverRefusedError("approvers_unresolved");
  const raw = rawApprovers(listed[0]);
  if (!Array.isArray(raw) || raw.length === 0 || !raw.every((name) => typeof name === "string" && name.trim().length > 0)) {
    throw new WorkflowApproverRefusedError("approvers_invalid");
  }
  return raw.map((name: string) => name.trim());
}

function rawApprovers(node: unknown): unknown {
  const config = node !== null && typeof node === "object" ? ownField(node, "config") : undefined;
  return config !== null && typeof config === "object" ? ownField(config, "approvers") : undefined;
}

function workflowNodes(workflow: unknown): readonly unknown[] {
  const nodes = workflow !== null && typeof workflow === "object" ? ownField(workflow, "nodes") : undefined;
  return Array.isArray(nodes) ? nodes : [];
}

function workflowEdges(workflow: unknown): readonly unknown[] {
  const edges = workflow !== null && typeof workflow === "object" ? ownField(workflow, "edges") : undefined;
  return Array.isArray(edges) ? edges : [];
}

function nodeText(node: unknown, key: string): string | undefined {
  const value = node !== null && typeof node === "object" ? ownField(node, key) : undefined;
  return typeof value === "string" ? value : undefined;
}

function childWorkflow(node: unknown): unknown {
  const config = node !== null && typeof node === "object" ? ownField(node, "config") : undefined;
  return config !== null && typeof config === "object" ? ownField(config, "workflow") : undefined;
}

function configText(node: unknown, key: string): string | undefined {
  const config = node !== null && typeof node === "object" ? ownField(node, "config") : undefined;
  const value = config !== null && typeof config === "object" ? ownField(config, key) : undefined;
  return typeof value === "string" ? value : undefined;
}

/**
 * Every step core would feed decision key `key` to, at every level: an approval step whose `approvalId` (else id)
 * is the key, alone or with a loop pass's `#pass<N>` after it, or whose node id is (core reads it when nothing is
 * stored under the approvalId); a handoff route whose `handoff:<edge id>` is the key; and, for each `workflow` step
 * `<step>/` or `map` step `<step>[<item>]/` that prefixes the key, the steps of its child the rest of the key reaches,
 * with and without a trailing `#pass<N>` (a child run inside a loop). Each step appears once. `#pass<N>` is matched
 * only where core puts it, never stripped from the middle of a key: in a graph with no loop approval, a key ending in
 * it is an ordinary approvalId. This is a superset of what core reads, so it fails closed: a step outside a loop whose
 * id is a listed loop step's approvalId is also counted for that step's `#pass<N>` keys.
 */
function approvalGatesFor(workflow: unknown, key: string, depth: number): readonly unknown[] {
  if (depth > MAX_DEPTH) throw new WorkflowApproverRefusedError("approvers_unresolved");
  const gates: unknown[] = workflowNodes(workflow).filter((node) => {
    if (nodeText(node, "kind") !== "approval") return false;
    const id = nodeText(node, "id");
    // As core reads it: a trimmed, non-blank approvalId, else the node id (workflow.ts stringConfig).
    const base = configText(node, "approvalId")?.trim() || id;
    if (key === id || (base !== undefined && key === base)) return true;
    return base !== undefined && key.startsWith(`${base}#pass`) && PASS_SUFFIX.test(key.slice(base.length));
  });
  if (key.startsWith("handoff:") && workflowEdges(workflow).some((edge) => `handoff:${nodeText(edge, "id") ?? ""}` === key)) {
    gates.push(HANDOFF_ROUTE);
  }
  for (const step of workflowNodes(workflow)) {
    const kind = nodeText(step, "kind");
    const id = nodeText(step, "id");
    if (id === undefined || (kind !== "workflow" && kind !== "map")) continue;
    const scope = kind === "workflow" ? `${id}/` : new RegExp(`^${escapeRegExp(id)}\\[\\d+\\]/`).exec(key)?.[0];
    if (scope === undefined || !key.startsWith(scope) || key.length === scope.length) continue;
    const rest = key.slice(scope.length);
    const unpassed = rest.replace(TRAILING_PASS, "");
    for (const childKey of unpassed.length > 0 && unpassed !== rest ? [rest, unpassed] : [rest]) {
      for (const gate of approvalGatesFor(childWorkflow(step), childKey, depth + 1)) {
        if (!gates.includes(gate)) gates.push(gate);
      }
    }
  }
  return gates;
}

/** A loop pass's suffix, the whole text. */
const PASS_SUFFIX = /^#pass[1-9]\d*$/;
/** A loop pass's suffix at the end of a key. */
const TRAILING_PASS = /#pass[1-9]\d*$/;

function escapeRegExp(text: string): string {
  return text.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

/** Whether any approval step in `workflow`, or in a child at any depth, has an `approvers` field. */
function namesApprovers(workflow: unknown, depth: number): boolean {
  if (depth > MAX_DEPTH) return true;
  return workflowNodes(workflow).some((node) => {
    const kind = nodeText(node, "kind");
    if (kind === "approval") return rawApprovers(node) !== undefined;
    return (kind === "workflow" || kind === "map") && namesApprovers(childWorkflow(node), depth + 1);
  });
}
