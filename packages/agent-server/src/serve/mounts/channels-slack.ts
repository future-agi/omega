import { setPresetDecision } from "../preset-decision.js";
import { registerKnownSecretValuesSource } from "@omega/core";
import { channelRunFailure, runReply } from "./channel-send.js";
import { findOperation } from "@omega/studio-protocol";
import { getInterrupt, listInterrupts, resolveInterrupt, StudioClient, StudioClientError } from "@omega/studio-protocol/client";
import { decideServeRequest, serveActionOf, serveThreadScopeOf, serveThreadStampOf, type ServeAuthHandlers } from "../auth/actions.js";
import type { ServeUpstream } from "../proxy.js";
import type { ServeMount } from "./types.js";
import { ChannelInbox } from "./channel-inbox.js";
import { openReplyPreview } from "./channel-stream.js";
import { findAdmittedRun } from "./channel-run-recovery.js";
import {
  checkSlackChannelConfig, createSlackChannelHandler, type SlackChannelActor, type SlackChannelApproval, type SlackChannelHandlerConfig,
  type SlackChannelHandlerOptions, type SlackChannelRunResult, type SlackChannelUpstream
} from "../../channels/slack-handler.js";
import { isReservedCredentialEnvName } from "./channel-credential-env.js";
import { joinChannelRun } from "./channel-tool-wait.js";
import { markChannelRunBody } from "./channel-run-body.js";
import { channelRunControl, openRunSteps, type ChannelRunControlSource } from "./channel-run-control.js";

/** Trusted host configuration: credentials are environment references, never inline values. */
export interface SlackChannelConfig extends SlackChannelHandlerConfig {
  readonly signingSecretRef: { readonly env: string }; readonly botTokenRef: { readonly env: string };
}
interface SlackChannelOptions {
  readonly upstream: ServeUpstream & { readonly token: string }; readonly auth?: ServeAuthHandlers; readonly draining: () => boolean;
  /**
   * Studio's reversible deployment stop. While it answers true, events and approval clicks get 503 `Deployment stopped`
   * before admission (Slack retries an event three times: at once, after 1 minute and after 5 minutes), and a queued
   * message that has not started its run waits for the resume. The mount stays open. With `control` an event is admitted, held and
   * answered once in its thread instead of the 503.
   */
  readonly stopped?: () => boolean;
  /**
   * Studio's deployment stop as a control source (stop, emergency stop and resume records, and the stop actor). With it a new message
   * while stopped is held and answered once instead of the 503, and each stop and resume posts once in the threads it concerns.
   */
  readonly control?: ChannelRunControlSource;
  readonly inbox?: ChannelInbox;
  /** Preview pacing of the Slack handler (see `SlackChannelHandlerOptions.pacing`); fixtures that fake the clock turn the shared caps off. */
  readonly pacing?: SlackChannelHandlerOptions["pacing"];
}
const fault = () => new Error("Slack channel operation failed");
/** Resolve before starting the project worker; the returned factory holds credentials only in the serve process. */
export function resolveSlackChannel(config: SlackChannelConfig, env: NodeJS.ProcessEnv) {
  config = structuredClone(config);
  const signingSecret = env[config.signingSecretRef.env], botToken = env[config.botTokenRef.env];
  if (isReservedCredentialEnvName(config.signingSecretRef.env) || isReservedCredentialEnvName(config.botTokenRef.env)) throw fault();
  if (!signingSecret || !botToken || signingSecret.length < 16 || botToken.length < 16) throw fault();
  checkSlackChannelConfig(config);
  // Core's process-held credential source is also used by provider/tool error masking. Keep it across rotation/close.
  registerKnownSecretValuesSource(() => [signingSecret, botToken]);
  return (options: SlackChannelOptions) => slackMount(config, signingSecret, botToken, options);
}
export function createSlackChannelMount(config: SlackChannelConfig, options: SlackChannelOptions & { readonly env?: NodeJS.ProcessEnv }) {
  return resolveSlackChannel(config, options.env ?? process.env)(options);
}

/**
 * The Studio-backed upstream `omega serve` uses: each call goes to the serve's Studio as the Slack actor's channel
 * principal, through the same authorization decision, thread stamp and scope as the front. Studio data's entry and
 * thread are checked here, where the data has them.
 */
function studioSlackUpstream(config: SlackChannelConfig, options: SlackChannelOptions, unavailable: () => boolean): SlackChannelUpstream {
  const clientFor = (actor: SlackChannelActor, closing: AbortSignal) => new StudioClient({
    baseUrl: `http://${options.upstream.host.includes(":") ? `[${options.upstream.host}]` : options.upstream.host}:${options.upstream.port}`, token: options.upstream.token,
    fetch: async (url, init) => {
      const method = init?.method ?? "GET", pathname = new URL(String(url)).pathname;
      const operation = findOperation(method.toLowerCase(), pathname), action = operation && serveActionOf(operation.operationId);
      if (!operation || !action) throw fault();
      // Each call has a transport deadline except join, which owns the admitted run until it ends or the server closes, and the
      // preview stream, which lives until its reader closes it (the reader's own signal rides along).
      const streaming = operation.operationId === "streamRun";
      const signal = operation.operationId === "joinRun" ? closing : streaming ? AbortSignal.any([closing, ...(init?.signal ? [init.signal] : [])])
        : AbortSignal.any([closing, AbortSignal.timeout(60_000)]);
      signal.throwIfAborted(); let onAbort!: () => void;
      try {
        const decision = await Promise.race([decideServeRequest(options.auth ?? {}, { ...action, operationId: operation.operationId, method, pathname,
          principal: { kind: "channel", id: actor.principal } }),
          new Promise<never>((_resolve, reject) => { onAbort = () => reject(fault()); signal.addEventListener("abort", onAbort, { once: true }); })]);
        signal.throwIfAborted();
        // A denied preview stream is a refusal the reader does not retry; every other denial ends the call.
        if (streaming && !decision.allow) return new Response(null, { status: 403 });
        if (!decision.allow || unavailable() || (method === "POST" && options.draining())) throw fault();
        // Same as the front: a create's stamp and a list's scope travel to Studio; a malformed one fails closed.
        const stamp = serveThreadStampOf(operation.operationId, decision), scope = serveThreadScopeOf(operation.operationId, decision);
        if (stamp === null || scope === null) throw fault();
        const headers = new Headers(init?.headers);
        if (stamp !== undefined) headers.set("x-omega-thread-stamp", JSON.stringify(stamp));
        if (scope !== undefined) headers.set("x-omega-thread-scope", JSON.stringify(scope));
        markChannelRunBody(headers, operation.operationId);
        // A run this channel starts carries its actor's decision on the one assistant it uses (preset-decision.ts).
        const decide = options.upstream.presetDecision;
        await setPresetDecision(headers, decide === undefined ? undefined : (verb, path, sent) =>
          decide(options.auth, { kind: "channel", id: actor.principal }, verb, path, sent), method, pathname, init?.body);
        return await fetch(url, { ...init, headers, redirect: "error", signal });
      } finally { signal.removeEventListener("abort", onAbort); }
    }
  });
  const entryId = config.entryId;
  return {
    async findOrCreateThread({ channelKey, idempotencyKey, actor, signal }) {
      const client = clientFor(actor, signal), metadata = { channelKey };
      const listed = await client.listThreads({ entry: entryId, metadata: JSON.stringify(metadata) });
      const thread = listed.threads[0] ?? await client.createThread({ entryId, metadata }, idempotencyKey);
      if (!thread.id || thread.entryId !== entryId || thread.metadata.channelKey !== channelKey) throw fault();
      return { threadId: thread.id };
    },
    async threadHasRuns({ threadId, actor, signal }) {
      // Asked only before a first message inside a Slack thread reads that thread; any other list shape fails closed.
      const listed = await clientFor(actor, signal).threadRuns(threadId);
      if (!Array.isArray(listed.runs)) throw fault();
      return listed.runs.length > 0;
    },
    async startRun({ threadId, input, idempotencyKey, admissionId, retry, heldByStop, delivery, actor, signal }) {
      const client = clientFor(actor, signal);
      // A run the stop held records when, beside its stamp, and the Slack user who sent it; Studio shows both only for this trusted channel client.
      const iso = (at: number) => new Date(at).toISOString();
      const held = heldByStop === undefined ? {}
        : { channelHeldByStop: { admittedAt: iso(heldByStop.admittedAt), heldAt: iso(heldByStop.heldAt), releasedAt: iso(heldByStop.releasedAt) } };
      const run = retry ? await findAdmittedRun(client, { threadId, entryId, stamp: admissionId })
        : await client.runOnThread(threadId, { entry: entryId, input, metadata: { channelInboxAdmission: admissionId, channelStartedBy: { channel: "Slack", userId: actor.userId }, ...held, ...(delivery === undefined ? {} : { channelDelivery: delivery }) } },
          { background: true, idempotencyKey });
      if (run === undefined) return null;
      if (!run.id || run.entryId !== entryId || run.threadId !== threadId) throw fault();
      return { runId: run.id };
    },
    async waitForRun({ runId, actor, signal, onProgress, onStep }) {
      const client = clientFor(actor, signal);
      // The preview stream runs beside the join and reports the reply so far; the join stays authoritative. Slack's chat.update
      // allows about one call per second per channel and its streams about one append per second; the handler paces its calls itself (1 s on a stream, 2 s on chat.update), so the upstream only has to report the newest text twice a second.
      // The 3,900 characters are the Slack adapter's message length. The handler's own message id is not known here, so a fixed
      // placeholder tells the engine that something is shown (an emptied draft is then reported as an empty text).
      const preview = onProgress === undefined ? undefined : openReplyPreview({ client, runId, signal, interval: 500, maxLength: 3_900,
        onPreview: async ({ text }) => { try { onProgress(text); } catch { /* a preview never fails the run */ } return { success: true, messageId: "preview" }; } });
      // The step names of a working message come from the run's tasks frames, read beside the join.
      const steps = onStep === undefined ? undefined : openRunSteps(client, runId, signal, onStep);
      let ended, decided!: () => void;
      const toolDecision = new Promise<void>(resolve => { decided = resolve; });
      try { ended = await joinChannelRun(client, runId, signal, decided); } finally { await preview?.finish(); await steps?.finish(); }
      const joined = ended ?? await client.getRun(runId);
      if (joined.id !== runId || joined.entryId !== entryId || !joined.threadId) throw fault();
      if (ended === undefined) return { runId, threadId: joined.threadId, entryId, status: "waiting", toolDecision };
      // A cancelled run's view names who stopped it (control); the handler then says so in place of the standard cancelled reply.
      const control = channelRunControl(joined);
      return { runId: joined.id, threadId: joined.threadId, entryId: joined.entryId, status: joined.status as SlackChannelRunResult["status"], output: runReply(joined), failure: channelRunFailure(joined),
        ...(control === undefined ? {} : { control }) };
    },
    async listApprovals({ runId, threadId, status, actor, signal }) {
      const list = await listInterrupts(clientFor(actor, signal), { runId, status });
      return list.interrupts.filter(item => item.status === status && item.kind === "approval" &&
        item.decisions.includes("approve") && item.decisions.includes("reject")).map((item): SlackChannelApproval => {
        if (item.entryId !== entryId || item.threadId !== threadId) throw fault();
        return { id: item.id, runId: item.runId, threadId: item.threadId, entryId: item.entryId, decisions: item.decisions,
          reason: item.reason, expiresAt: item.expiresAt, status, label: item.label, nodeId: item.nodeId,
          ...(item.resolution?.decision === "approve" || item.resolution?.decision === "reject" || item.resolution?.decision === "respond"
            ? { resolution: { decision: item.resolution.decision, resolvedAt: item.resolution.resolvedAt } } : {}) };
      });
    },
    async getApproval({ approvalId, actor, signal }) {
      let item;
      try { item = await getInterrupt(clientFor(actor, signal), approvalId); }
      catch (error) {
        // Only Studio's own "this interrupt does not exist" (its run or thread was deleted) means gone; anything else throws.
        if (error instanceof StudioClientError && error.status === 404 && error.code === "interrupt_not_found") return null;
        throw error;
      }
      if (item.entryId !== entryId || !item.threadId) throw fault();
      // Only approval requests count; any other kind of interrupt is not this gate's.
      if (item.kind !== "approval") return null;
      return { id: item.id, runId: item.runId, threadId: item.threadId, entryId: item.entryId, decisions: item.decisions, reason: item.reason,
        expiresAt: item.expiresAt, status: item.status === "pending" ? "pending" : "resolved", label: item.label, nodeId: item.nodeId };
    },
    async resolveApproval({ approvalId, decision, reason, idempotencyKey, actor, signal }) {
      const resolved = await resolveInterrupt(clientFor(actor, signal), approvalId, { decision, ...(reason === undefined ? {} : { reason }) },
        { background: true, idempotencyKey });
      if (resolved.run.entryId !== entryId || resolved.interrupt.id !== approvalId || resolved.interrupt.runId !== resolved.run.id ||
        resolved.interrupt.entryId !== entryId || !resolved.run.threadId || resolved.interrupt.threadId !== resolved.run.threadId ||
        resolved.interrupt.status !== "resolved") throw fault();
      return { runId: resolved.run.id, threadId: resolved.run.threadId, entryId: resolved.run.entryId, approvalId: resolved.interrupt.id, status: "resolved" };
    }
  };
}

// The front reads the node request; the handler reads a WHATWG Request. Cancelling the body drains the request.
function webRequest(c: Parameters<ServeMount["handle"]>[0]): Request {
  const iterator = c.req.iterator({ destroyOnReturn: false });
  const body = new ReadableStream<Uint8Array>({
    async pull(controller) {
      const next = await iterator.next();
      if (next.done) controller.close(); else controller.enqueue(new Uint8Array(Buffer.from(next.value as Buffer)));
    },
    cancel() { void iterator.return?.(); c.req.resume(); }
  });
  const headers = new Headers();
  for (const [name, value] of Object.entries(c.req.headers)) {
    if (typeof value === "string") headers.set(name, value);
    else if (Array.isArray(value)) for (const item of value) headers.append(name, item);
  }
  return new Request(`http://serve.invalid${c.pathname}`, { method: "POST", headers, body, duplex: "half" } as RequestInit);
}

function slackMount(config: SlackChannelConfig, signingSecret: string, botToken: string, options: SlackChannelOptions) {
  // eslint-disable-next-line prefer-const -- assigned once below; the upstream reads it lazily.
  let handler: ReturnType<typeof createSlackChannelHandler>;
  const upstream = { ...studioSlackUpstream(config, options, () => handler.state().status === "disabled"), ...(options.control === undefined ? {} : { control: options.control }) };
  handler = createSlackChannelHandler({ config, secrets: { signingSecret: () => signingSecret, botToken: () => botToken }, upstream,
    draining: options.draining, ...(options.stopped === undefined ? {} : { stopped: options.stopped }),
    ...(options.inbox === undefined ? {} : { inbox: options.inbox }), ...(options.pacing === undefined ? {} : { pacing: options.pacing }) });
  const eventsPath = `/channels/slack/${config.entryId}`, interactionsPath = `${eventsPath}/interactions`;
  const mount = {
    name: "channels-slack", matches: ({ method, pathname }) => method === "POST" && (pathname === eventsPath || pathname === interactionsPath),
    access: () => "open",
    async handle(c) {
      // This deadline runs before the handler's own: a slow body drops the connection without an answer, as before.
      const timer = setTimeout(() => c.req.destroy(), 2_500); timer.unref();
      try {
        let request: Request;
        try { request = webRequest(c); } catch { c.req.resume(); c.sendJson(400, { error: "Invalid Slack request" }, false, { ...c.cors }); return; }
        const response = await (c.pathname === interactionsPath ? handler.interactions(request) : handler.events(request));
        const body: unknown = await response.json();
        if (response.status !== 200) c.req.resume();
        if (!c.res.headersSent && !c.res.destroyed) c.sendJson(response.status, body, false, { ...c.cors });
      } catch {
        // As before: an unexpected failure answers the fixed 400 on this open route, never a raw error (lens #6111 P2-1).
        c.req.resume();
        if (!c.res.headersSent && !c.res.destroyed) c.sendJson(400, { error: "Invalid Slack request" }, false, { ...c.cors });
      } finally { clearTimeout(timer); }
    }
  } satisfies ServeMount;
  return Object.assign(mount, { settled: () => handler.settled(), close: (graceMs: number) => handler.close(graceMs), state: () => handler.state() });
}
