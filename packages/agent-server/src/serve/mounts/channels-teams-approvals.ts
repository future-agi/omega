import { createHash, createHmac, randomBytes, timingSafeEqual } from "node:crypto";
import { CHANNEL_APPROVED_FAILED, CHANNEL_DENIED, runReply } from "./channel-send.js";
import { channelApprovalDecidedText, channelApprovalNotAllowed, channelApprovalPrompt, channelApprovalRecord, channelDecisionReason, channelDisplayName, channelTeamsText } from "./channel-approval-text.js";
import { isTeamsServiceUrlAllowed, type createTeamsAdapter, type MessageEvent } from "@omega/gateway";
import { listInterrupts, resolveInterrupt, type StudioClient, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol/client";
import type { TeamsChannelConfig } from "./channels-teams.js";

// Deliberately process-local: neither the signing key nor pending tokens survive a serve restart.
const approvalKey = randomBytes(32);
// Capture exec itself; a captured test would still look up the mutable exec method.
const approvalTokenExec = RegExp.prototype.exec.bind(/^([A-Za-z0-9_-]{32})\.([A-Za-z0-9_-]{43})$/);
const fault = () => new Error("Teams channel operation failed");
interface ApprovalContext {
  readonly event: MessageEvent; readonly tenant: string; readonly serviceUrl: string;
}
interface ApprovalOptions {
  readonly clientFor: (tenant: string, userId: string) => StudioClient;
  readonly adapterFor: (serviceUrl: string) => Pick<ReturnType<typeof createTeamsAdapter>, "sendCard" | "updateCard">;
  readonly deliver: (event: MessageEvent, key: string, output: unknown) => Promise<void>;
  /** The run once it has ended or waits at an approval, or undefined when it waits for a decision on a tool call: the mount carries it on. */
  readonly join: (client: StudioClient, runId: string, event: MessageEvent) => Promise<StudioRunView | undefined>;
  readonly enqueue: (key: string, work: () => Promise<void>) => void;
  readonly unavailable: () => boolean;
  readonly draining: () => boolean;
  /** The deployment's stop: while it answers true, a valid click decides nothing and its card stays usable. */
  readonly stopped?: () => boolean;
}
interface PendingApproval {
  readonly binding: string; readonly run: StudioRunView; readonly interrupt: StudioInterrupt;
  readonly context: ApprovalContext; readonly key: string; readonly messageId: string;
}
const object = (value: unknown): Record<string, unknown> | undefined =>
  typeof value === "object" && value !== null && !Array.isArray(value) ? value as Record<string, unknown> : undefined;
const nonempty = (value: unknown): value is string => typeof value === "string" && value.length > 0;
const signature = (binding: string) => createHmac("sha256", approvalKey).update(binding).digest("base64url");
const sameRun = (value: StudioRunView, run: StudioRunView) => value.id === run.id && value.entryId === run.entryId && value.threadId === run.threadId;
const expired = (item: StudioInterrupt) => item.expiresAt !== null && !(Date.parse(item.expiresAt) > Date.now());
// TextBlock text is Teams markdown: the prompt and the decided line (record text, clicker names) are escaped to show as typed.
const card = (text: string, actions: readonly Record<string, unknown>[] = []) => ({ type: "AdaptiveCard", version: "1.4",
  body: [{ type: "TextBlock", text: channelTeamsText(text), wrap: true }], actions });

/** Teams UI only: Studio owns the current interrupt, authorization and resumption of its original run. */
export function createTeamsApprovals(config: TeamsChannelConfig, options: ApprovalOptions) {
  const pending = new Map<string, PendingApproval>(), approvers = config.approvers ?? config.allowedUsers;

  async function complete(event: MessageEvent, key: string, rejected: boolean) {
    // The mount commits this fixed text before sending; recovery never needs Studio error/output values.
    await options.deliver(event, key, rejected ? CHANNEL_DENIED : CHANNEL_APPROVED_FAILED);
    if (!rejected) throw fault(); // Preserve failure reporting, but only after completing the inbox item.
  }

  async function post(client: StudioClient, run: StudioRunView, context: ApprovalContext, key: string): Promise<boolean> {
    const terminal = run.status === "failed" || run.status === "refused" || run.status === "cancelled";
    if (!terminal && run.status !== "waiting" && run.status !== "interrupted") return false;
    if (options.unavailable() || run.entryId !== config.entryId || !run.threadId || !config.allowedTenants.includes(context.tenant) ||
      !isTeamsServiceUrlAllowed(context.serviceUrl, config.allowedServiceHosts)) throw fault();
    const status = terminal ? "resolved" : "pending";
    const list = await listInterrupts(client, { runId: run.id, status });
    const approvals = list.interrupts.filter(item => item.status === status && item.kind === "approval" &&
      item.decisions.includes("approve") && item.decisions.includes("reject"));
    for (const interrupt of approvals) {
      if (!interrupt.id || interrupt.runId !== run.id || interrupt.entryId !== config.entryId || interrupt.threadId !== run.threadId || (!terminal && expired(interrupt))) throw fault();
    }
    if (terminal) {
      // Restart may have lost the click after Studio resolved it but before any reply was committed.
      const decided = approvals.filter(item => item.resolution?.decision === "approve" || item.resolution?.decision === "reject" || item.resolution?.decision === "respond")
        .sort((a, b) => Date.parse(b.resolution!.resolvedAt) - Date.parse(a.resolution!.resolvedAt))[0];
      if (!decided) return false;
      await complete(context.event, key, decided.resolution!.decision !== "approve");
      return true; // Handled here; the mount must not fall through to its success-only delivery path.
    }
    for (const interrupt of approvals) {
      // A second parallel approval must not re-post an earlier, still-pending card.
      if ([...pending.values()].some(item => item.run.id === run.id && item.interrupt.id === interrupt.id)) continue;
      const nonce = randomBytes(24).toString("base64url"), { event, tenant, serviceUrl } = context;
      const binding = JSON.stringify([config.deploymentId, config.appId, config.entryId, run.id, interrupt.id, run.threadId,
        tenant, event.source.chatId, event.source.threadId, serviceUrl, nonce]);
      const token = `${nonce}.${signature(binding)}`;
      // Teams sends no names for the configured ids, so who may decide shows them as configured.
      const text = channelApprovalPrompt(channelApprovalRecord(interrupt, approvers, "teams"), approvers, 2900, { deny: "Reject" }).text;
      const sent = await options.adapterFor(serviceUrl).sendCard(event.source.chatId, card(text, [
        { type: "Action.Execute", title: "Approve", verb: "omega_approve", data: { token },
          fallback: { type: "Action.Submit", title: "Approve", data: { action: "omega_approve", token } } },
        { type: "Action.Execute", title: "Reject", verb: "omega_reject", data: { token },
          fallback: { type: "Action.Submit", title: "Reject", data: { action: "omega_reject", token } } }
      ]), event.replyToMessageId ?? event.messageId ?? "");
      if (!sent.success || !sent.messageId) throw fault();
      pending.set(nonce, { binding, run, interrupt, context, key, messageId: sent.messageId });
    }
    return approvals.length > 0;
  }

  async function decide(nonce: string, item: PendingApproval, token: string, userId: string, display: string, decision: "approve" | "reject") {
    if (options.unavailable() || options.draining() || expired(item.interrupt)) throw fault();
    const client = options.clientFor(item.context.tenant, userId);
    let resolved;
    try {
      resolved = await resolveInterrupt(client, item.interrupt.id, { decision,
        ...(decision === "reject" ? { reason: channelDecisionReason("Teams", decision, display) } : {}) },
        { background: true, idempotencyKey: `teams:${createHash("sha256").update(token).digest("hex")}` });
    } catch (error) {
      // Serve refused this clicker (the step's approvers do not name them), as the local approvers check would: nothing was
      // decided, so the card stays usable for an approver who may decide.
      if (channelApprovalNotAllowed(error) && !pending.has(nonce)) pending.set(nonce, item);
      throw error;
    }
    if (!sameRun(resolved.run, item.run) || resolved.interrupt.id !== item.interrupt.id || resolved.interrupt.runId !== item.run.id ||
      resolved.interrupt.entryId !== config.entryId || resolved.interrupt.threadId !== item.run.threadId || resolved.interrupt.status !== "resolved") throw fault();
    const text = channelApprovalDecidedText(decision, display);
    // UI failure must not lose the final reply; shutdown tracks both operations until they settle.
    const results = await Promise.allSettled([
      (async () => {
        const updated = await options.adapterFor(item.context.serviceUrl).updateCard(item.context.event.source.chatId, item.messageId, card(text));
        if (!updated.success) throw fault();
      })(),
      (async () => {
        const joined = await options.join(client, item.run.id, item.context.event);
        if (joined === undefined) return;
        if (!sameRun(joined, item.run)) throw fault();
        if (joined.status === "failed" || joined.status === "refused" || joined.status === "cancelled") {
          await complete(item.context.event, item.key, decision === "reject"); return;
        }
        if (await post(client, joined, item.context, item.key)) return;
        if (joined.status !== "succeeded") throw fault();
        await options.deliver(item.context.event, item.key, runReply(joined));
      })()
    ]);
    if (results.some(result => result.status === "rejected")) throw fault();
  }

  /** Called only on the configured route, after Bot Framework JWT verification over this activity. */
  function interact(raw: string): "accepted" | "refused" | "unavailable" | "stopped" {
    const activity = object(JSON.parse(raw));
    if (!activity) return "refused";
    let data = object(activity.value), action: unknown = data?.action;
    if (activity.type === "invoke") {
      if (activity.name === "adaptiveCard/action") {
        const execute = object(data?.action);
        if (execute?.type !== "Action.Execute") return "refused";
        action = execute.verb; data = object(execute.data);
      } else if (activity.name !== "actionableMessage/executeAction") return "refused";
    }
    const from = object(activity.from), recipient = object(activity.recipient), conversation = object(activity.conversation);
    if (!from || !conversation || !data) return "refused";
    const channelData = object(activity.channelData);
    const channelTenant = object(channelData && Object.hasOwn(channelData, "tenant") ? channelData.tenant : undefined)?.id;
    const conversationTenant = Object.hasOwn(conversation, "tenantId") ? conversation.tenantId : undefined;
    const tenant = channelTenant ?? conversationTenant, userId = nonempty(from.aadObjectId) ? from.aadObjectId : from.id;
    const token = Object.hasOwn(data, "token") ? data.token : undefined;
    if ((activity.type !== "invoke" && activity.type !== "message") || activity.channelId !== "msteams" || !nonempty(activity.id) ||
      !nonempty(userId) || from.role === "bot" || (nonempty(from.id) && from.id === recipient?.id) ||
      from.id === config.appId || from.id === `28:${config.appId}` || from.aadObjectId === config.appId || !approvers.includes(userId) ||
      !nonempty(tenant) || !config.allowedTenants.includes(tenant) ||
      (channelTenant !== undefined && conversationTenant !== undefined && channelTenant !== conversationTenant) ||
      !nonempty(conversation.id) || !nonempty(activity.serviceUrl) || !isTeamsServiceUrlAllowed(activity.serviceUrl, config.allowedServiceHosts) ||
      (action !== "omega_approve" && action !== "omega_reject") || typeof token !== "string") return "refused";
    const match = approvalTokenExec(token);
    if (!match) return "refused";
    const nonce = match[1]!, item = pending.get(nonce);
    if (!item || !timingSafeEqual(Buffer.from(match[2]!), Buffer.from(signature(item.binding))) || expired(item.interrupt) ||
      // replyToId is optional and Teams often omits it on card callbacks; when present it must name this card.
      (activity.replyToId !== undefined && activity.replyToId !== item.messageId) || item.context.tenant !== tenant || item.context.event.source.chatId !== conversation.id ||
      item.context.serviceUrl !== activity.serviceUrl) return "refused";
    if (options.draining() || options.unavailable()) return "unavailable";
    if (options.stopped?.() === true) return "stopped";
    // Consume synchronously before enqueue or await: retries and simultaneous buttons can never resume twice.
    pending.delete(nonce);
    const decision = action === "omega_approve" ? "approve" : "reject";
    // The clicker's Teams name when the activity carries one, else the id the approvers list matched.
    const display = channelDisplayName(Object.hasOwn(from, "name") ? from.name : undefined, userId);
    options.enqueue(item.key, () => decide(nonce, item, token, userId, display, decision));
    return "accepted";
  }
  return { post, interact, clear: () => pending.clear() };
}
