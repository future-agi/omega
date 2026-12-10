// Step approvers: one concern. An approval step's config may name `approvers` (identities or emails). Under omega serve
// a decision on that step is taken only from a listed caller: the serve auth user's identity or email, or the id of a
// `user:<id>` receipt actor. Every decision path calls checkStepApprovers before it claims the row
// (interrupts/decisions.ts: one interrupt, a batch, and so the approvals route and channels too), so a refusal decides
// nothing. A value that is not a non-empty list of non-blank strings refuses everyone (fail closed). A step that names
// no approvers keeps the roles check alone. Under `omega dev` the one local caller is OMEGA_APPROVER when set, else the
// OS user name (as `omega workflow approve` names the CLI user), and a step's approvers are checked against that name.

import { userInfo } from "node:os";
import type { AgentWorkflow } from "@omega/core";
import { approvalRefusalError } from "@omega/studio-protocol";
import type { ServeAuthUser } from "../receipts/auth-user.js";
import type { StudioServerState } from "../routes/route.js";
import type { StudioInterruptRow } from "../interrupts/interrupt-store.js";

/** A step's approvers: the list, `invalid` (refuses everyone), or undefined when the step names none. */
export type StudioStepApprovers = readonly string[] | "invalid" | undefined;

type WorkflowShape = Pick<AgentWorkflow, "nodes" | "edges">;

const own = (value: object, key: string): unknown => Object.hasOwn(value, key) ? (value as Record<string, unknown>)[key] : undefined;
const plain = (value: unknown): value is object => typeof value === "object" && value !== null && !Array.isArray(value);

/** The config of the approval step `nodeId` of `workflow`, or undefined when there is no such approval step. */
function approvalConfigOf(workflow: WorkflowShape | undefined, nodeId: string): object | undefined {
  const node = workflow?.nodes.find((item) => item.id === nodeId);
  if (node === undefined || node.kind !== "approval") return undefined;
  const config = own(node, "config");
  return plain(config) ? config : {};
}

/** The approvers the approval step `nodeId` names in its config (see StudioStepApprovers). */
export function stepApproversOf(workflow: WorkflowShape | undefined, nodeId: string): StudioStepApprovers {
  const config = approvalConfigOf(workflow, nodeId);
  if (config === undefined || !Object.hasOwn(config, "approvers")) return undefined;
  const value = own(config, "approvers");
  if (value === undefined) return undefined;
  if (!Array.isArray(value) || value.length === 0 || !value.every((item) => typeof item === "string" && item.trim() !== "")) return "invalid";
  return value.map((item: string) => item.trim());
}

/** What a deny does on the approval step `nodeId`: it takes the reject branch when an edge out of it has a condition, it lets the run go on when the step is not required. */
export function stepOnDenyOf(workflow: WorkflowShape | undefined, nodeId: string): "branch" | "continue" | undefined {
  const config = approvalConfigOf(workflow, nodeId);
  if (config === undefined) return undefined;
  // The same rule as core's approvalBranches (workflow.ts): any conditional edge out of the step routes on the decision.
  const branches = workflow!.edges.some((edge) => edge.source === nodeId
    && (own(edge, "condition") !== undefined || (plain(own(edge, "config")) && own(own(edge, "config") as object, "condition") !== undefined)));
  if (branches) return "branch";
  return own(config, "required") === false ? "continue" : undefined;
}

/** Who the caller is, as an approvers list names people: the serve user's identity and email, and a `user:<id>` actor's id. */
export function approverIdentitiesOf(actor: string, user: ServeAuthUser | undefined): string[] {
  const ids: string[] = [];
  if (user !== undefined) {
    ids.push(user.identity);
    const display = own(user, "display");
    const email = plain(display) ? own(display, "email") : undefined;
    if (typeof email === "string" && email !== "") ids.push(email);
  }
  if (actor.startsWith("user:") && actor.length > "user:".length) ids.push(actor.slice("user:".length));
  return ids;
}

/** The local caller's approver name under omega dev: OMEGA_APPROVER when set, else the OS user name (USER, USERNAME), else none. */
export function localApproverIdentity(env: NodeJS.ProcessEnv = process.env): string | undefined {
  const configured = env.OMEGA_APPROVER?.trim();
  if (configured !== undefined && configured.length > 0) return configured;
  try {
    const name = userInfo().username.trim();
    if (name.length > 0) return name;
  } catch { /* No passwd entry for this uid: the login variables below. */ }
  for (const value of [env.USER, env.USERNAME]) {
    const name = value?.trim();
    if (name !== undefined && name.length > 0) return name;
  }
  return undefined;
}

/**
 * Refuses (403 APPROVAL_NOT_ALLOWED) a decision on an approval step that names approvers when the caller is not one of
 * them: under omega serve the authenticated caller (the operator key included), under omega dev the local approver
 * name (localApproverIdentity). Any other row, or a step with no approvers, passes.
 */
export function checkStepApprovers(
  state: Pick<StudioServerState, "identity">, row: Pick<StudioInterruptRow, "id" | "kind" | "nodeId">, workflow: WorkflowShape | undefined,
  actor: string, user: ServeAuthUser | undefined
): void {
  if (row.kind !== "approval") return;
  const approvers = stepApproversOf(workflow, row.nodeId);
  if (approvers === undefined) return;
  const local = localApproverIdentity();
  const ids = state.identity?.mode === "serve" ? approverIdentitiesOf(actor, user) : local === undefined ? [] : [local];
  if (approvers !== "invalid" && ids.some((id) => approvers.includes(id))) return;
  throw approvalRefusalError("APPROVAL_NOT_ALLOWED", { interruptId: row.id });
}
