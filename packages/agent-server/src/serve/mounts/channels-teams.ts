import { setPresetDecision } from "../preset-decision.js";
import { createHash } from "node:crypto";
import { registerKnownSecretValuesSource, type ContentPart } from "@omega/core";
import { chunkMessage, createTeamsAdapter, sendWithRetry, SEND_RETRY_FINAL_MAX_ATTEMPTS, type SendResult, teamsFileRefusal, createTeamsTokenVerifier, decodeTeamsActivity, isTeamsAttachmentUrlAllowed, isTeamsServiceUrlAllowed, type MessageEvent } from "@omega/gateway";
import { findOperation } from "@omega/studio-protocol";
import { StudioClient } from "@omega/studio-protocol/client";
import { decideServeRequest, serveActionOf, serveThreadScopeOf, serveThreadStampOf, type ServeAuthHandlers } from "../auth/actions.js";
import { runBodyFits } from "../../channels/media-run-body.js";
import { INBOUND_FILE_REFUSAL, inboundRunInput, readInboundFiles, resolveInboundFileLimits, type InboundFileLimits } from "../../channels/inbound-files.js";
import type { ServeUpstream } from "../proxy.js";
import type { ServeMount } from "./types.js";
import { channelRunEnding, channelRunFailure, channelRunText, deliverIncomplete, dropReplyPreview, FINAL_EDIT_MAX_WAIT_MS, incompleteLine, readReplyPreview, recordReplyPreview, replyChunks, sendFinalOverPreview, sendReplyChunks, type IncompleteReason, type RecordedPreview, runReply } from "./channel-send.js";
import { openReplyPreview, type ReplyPreview, type ReplyPreviewResult } from "./channel-stream.js";
import { ChannelInbox, replyProgressKey, type ChannelInboxItem } from "./channel-inbox.js";
import { bucketFor, startCue, type CueTicker, type TokenBucketSpec } from "./channel-cue.js";
import { joinChannelRun, tellToolWait } from "./channel-tool-wait.js";
import { createTeamsApprovals } from "./channels-teams-approvals.js";
import { recoverChannelRun } from "./channel-run-recovery.js";
import { createChannelStopHold } from "./channel-stop-hold.js";
import { createChannelRedrive } from "./channel-redrive.js";
import { isReservedCredentialEnvName } from "./channel-credential-env.js";
import { markChannelRunBody } from "./channel-run-body.js";
import { channelCancelledText, channelPlainText, channelRunControl, createChannelRunControl, type ChannelRunControlSource } from "./channel-run-control.js";

/** Trusted host configuration. The password is an environment reference, never an inline value. */
export interface TeamsChannelConfig {
  readonly deploymentId: string; readonly entryId: string; readonly appId: string;
  /** App registration tenant; omit for a multi-tenant bot's botframework.com grant. */
  readonly tenantId?: string;
  readonly allowedTenants: readonly string[]; readonly allowedUsers: readonly string[];
  /** Teams users allowed to decide approvals; defaults to allowedUsers. An empty list denies all decisions. */
  readonly approvers?: readonly string[];
  readonly appPasswordRef: { readonly env: string };
  /** Hostnames only; defaults to *.botframework.com and smba.trafficmanager.net. */
  readonly allowedServiceHosts?: readonly string[];
  /** Show Teams' typing indicator while a run works: once at run start, then every 3 seconds for at most 2 minutes. Defaults to true; `false` turns it off. */
  readonly indicators?: boolean;
  /**
   * Hostnames only (exact, or `*.` for subdomains); defaults to `*.sharepoint.com`, where Teams uploads live. An uploaded file's
   * download link is fetched only from these hosts. They never receive the bot's access token and never serve replies:
   * `allowedServiceHosts` is a separate list.
   */
  readonly allowedFileHosts?: readonly string[];
  /**
   * Images and uploaded files (images, audio, PDF, plain text, CSV, JSON) reach the run as inline content parts. An uploaded
   * file is fetched only from `allowedFileHosts`, an inline image only from the activity's own service host; the bot's access
   * token is sent only for inline images, and only to that service host. A message with a file that cannot be read gets
   * the one reply "I can't read that file" and starts no run. Each limit can only be lowered: 4 files, 10 MiB each, 30 s in all.
   */
  readonly inboundFiles?: InboundFileLimits;
  /**
   * Show the reply while the run works as a Teams stream (typing activities with `streaminfo`): an informative "Working…" update
   * first, then the text every 1.5 s, one call after the other; the finished answer closes the stream. When Teams refuses the stream
   * the reply is one message edited in place. Defaults to true; `false` sends the final reply only. Approval continuations and
   * restart recovery never open a stream.
   */
  readonly streaming?: boolean;
}
/** Where Teams keeps an uploaded file: the tenant's SharePoint and OneDrive hosts. */
const DEFAULT_FILE_HOSTS: readonly string[] = ["*.sharepoint.com"];
/** A host list holds only plain hostnames, or `*.` then one: no scheme, port, path, credentials or a bare wildcard. */
const validFileHosts = (value: unknown): value is readonly string[] => Array.isArray(value) && value.length <= 64 &&
  value.every(host => typeof host === "string" && /^(\*\.)?[a-z0-9]([a-z0-9-]*[a-z0-9])?(\.[a-z0-9]([a-z0-9-]*[a-z0-9])?)+$/i.test(host));
interface TeamsChannelOptions {
  readonly upstream: ServeUpstream & { readonly token: string }; readonly auth?: ServeAuthHandlers; readonly draining: () => boolean;
  /**
   * Studio's reversible deployment stop. While it answers true, verified and allowed activities and approval clicks get
   * 503 `Deployment stopped` before admission, and a queued message that has not started its run waits for the resume.
   * Microsoft does not document a redelivery of a refused activity, so the user may need to send it again. The mount stays open.
   */
  readonly stopped?: () => boolean;
  /**
   * Studio's deployment stop as a control source. With it a new message while stopped is admitted, held and answered once (the
   * activity gets 200), each applied stop posts once in the conversations with work, and a resume posts once and runs what was held.
   */
  readonly control?: ChannelRunControlSource;
  readonly inbox?: ChannelInbox;
  /** Trusted connector transport override for offline fixtures; Studio still uses its private loopback. */
  readonly fetch?: typeof fetch;
}
const fault = () => new Error("Teams channel operation failed");
// 60 operations per 30 s per thread is the platform cap: message calls go at 1.5 a second at most, below the 2 a second it allows.
let mountCount = 0;
const MESSAGE_BUCKET: TokenBucketSpec = { capacity: 10, refillPerSec: 1.5 };
// Capture exec itself; a captured test would still look up the mutable exec method.
const tenantIdExec = RegExp.prototype.exec.bind(/^[A-Za-z0-9][A-Za-z0-9.-]*$/);
/** Resolve and register host-held credentials before starting the project worker. */
export function resolveTeamsChannel(config: TeamsChannelConfig, env: NodeJS.ProcessEnv) {
  config = structuredClone(config);
  const password = env[config.appPasswordRef.env], held = new Set<string>();
  const tenantId = Object.hasOwn(config, "tenantId") ? config.tenantId : undefined;
  if (isReservedCredentialEnvName(config.appPasswordRef.env)) throw fault();
  try { resolveInboundFileLimits(Object.hasOwn(config, "inboundFiles") ? config.inboundFiles : undefined); } catch { throw fault(); }
  if (Object.hasOwn(config, "allowedFileHosts") && !validFileHosts(config.allowedFileHosts)) throw fault();
  if (!password || password.length < 16 || !config.appId || !config.deploymentId || !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(config.entryId) ||
    (tenantId !== undefined && tenantIdExec(tenantId) === null)) throw fault();
  held.add(password); registerKnownSecretValuesSource(() => [...held]);
  return (options: TeamsChannelOptions) => teamsMount(config, password, held, options);
}
export function createTeamsChannelMount(config: TeamsChannelConfig, options: TeamsChannelOptions & { readonly env?: NodeJS.ProcessEnv }) {
  return resolveTeamsChannel(config, options.env ?? process.env)(options);
}
function teamsMount(config: TeamsChannelConfig, password: string, held: Set<string>, options: TeamsChannelOptions) {
  type Payload = { event: MessageEvent; tenant: string; serviceUrl: string };
  const inbox = options.inbox ?? new ChannelInbox(), installation = createHash("sha256").update(JSON.stringify([config.deploymentId, config.appId, config.entryId])).digest("hex");
  const active = new Set<string>(), jobs = new Set<Promise<void>>(), queues = new Map<string, Promise<void>>(), closing = new AbortController();
  const adapters = new Map<string, ReturnType<typeof createTeamsAdapter>>();
  // Keep waiting admissions undelivered until the approval continuation has sent its final reply.
  const deliveries = new WeakMap<MessageEvent, ChannelInboxItem<Payload>>();
  const transport: typeof fetch = (url, init) => (options.fetch ?? fetch)(url, { ...init, redirect: "error",
    signal: AbortSignal.any([closing.signal, init?.signal ?? AbortSignal.timeout(60_000)]) });
  // File downloads follow redirects themselves (inside one host only), so they use a transport that does not force "error".
  const fileTransport: typeof fetch = (url, init) => (options.fetch ?? fetch)(url, { ...init, signal: AbortSignal.any([closing.signal, init?.signal ?? AbortSignal.timeout(60_000)]) });
  const fileHosts = Object.hasOwn(config, "allowedFileHosts") && config.allowedFileHosts !== undefined ? config.allowedFileHosts : DEFAULT_FILE_HOSTS;
  const fileLimits = resolveInboundFileLimits(Object.hasOwn(config, "inboundFiles") ? config.inboundFiles : undefined);
  const verify = createTeamsTokenVerifier({ appId: config.appId, fetch: transport });
  const adapterFor = (serviceUrl: string) => {
    let adapter = adapters.get(serviceUrl);
    if (!adapter) {
      const tenantId = Object.hasOwn(config, "tenantId") ? config.tenantId : undefined;
      adapter = createTeamsAdapter({ appId: config.appId, appPassword: password, serviceUrl, fetch: transport, onAccessToken: token => { held.add(token); },
        ...(tenantId === undefined ? {} : { tenantId }),
        ...(config.allowedServiceHosts === undefined ? {} : { allowedServiceHosts: config.allowedServiceHosts }) });
      adapters.set(serviceUrl, adapter); if (adapters.size > 32) adapters.delete(adapters.keys().next().value!);
    }
    return adapter;
  };
  // At most one open stream per conversation: Teams allows one, and the holder is the run that reserved it.
  const holders = new Set<string>(), liveStreams = new Map<string, { id: string; sequence: number; openedAt: number }>();
  // Teams closes a stream 10 minutes after its first content; the stream hands over to PUT edits a minute earlier.
  const STREAM_LIFETIME_MS = 9 * 60_000;
  const streamBody = (event: MessageEvent, text: string, info: Record<string, unknown>, type: "typing" | "message") =>
    ({ type, replyToId: event.replyToMessageId, text, entities: [info] });
  // Message calls of one conversation (stream updates, edits, sends, deletes) share one bucket below Teams' 60 operations per 30 s per
  // thread (https://learn.microsoft.com/microsoftteams/platform/bots/how-to/rate-limit); typing does not take from it.
  const bucketPrefix = `teams:${++mountCount}:`;
  const pace = (chatId: string) => bucketFor(bucketPrefix + chatId, MESSAGE_BUCKET).take(closing.signal);
  // The final activity ends the stream with the given text (no streamSequence); a refusal falls back to a PUT of the stream activity.
  // A throttle is returned as it is: the final's retry loop waits it out and tries the stream's final activity again.
  // A stream recorded as "stream" before a restart is closed with a final activity too (its streamId is the recorded id); one that
  // already handed over to PUT edits is edited.
  const closeLiveStream = async (adapter: ReturnType<typeof createTeamsAdapter>, event: MessageEvent, id: string, text: string, recordedMode?: string): Promise<SendResult> => {
    const chatId = event.source.chatId, live = liveStreams.get(chatId);
    await pace(chatId);
    if ((live === undefined || live.id !== id) && recordedMode !== "stream") return adapter.edit(chatId, id, text);
    const closed = await adapter.streamActivity(chatId, streamBody(event, text, { type: "streaminfo", streamId: id, streamType: "final" }, "message"));
    if (closed.success) { liveStreams.delete(chatId); return { ...closed, messageId: id }; }
    if (closed.retryable === true) return closed;
    await pace(chatId);
    const edited = await adapter.edit(chatId, id, text);
    if (edited.success) liveStreams.delete(chatId);
    return edited;
  };
  // A draft that could not become the reply stays until the final is sent and goes right after it: a delete activity posts no message, so
  // it does not notify (Bot Framework Delete Activity, adapter.remove). When Teams refuses it, the stream is closed with the documented
  // final activity keeping what it shows (https://learn.microsoft.com/microsoftteams/platform/bots/streaming-ux), so nothing is left
  // looking unfinished. Best effort: the answer is already sent. This is the only delete.
  const removeDraft = async (adapter: ReturnType<typeof createTeamsAdapter>, event: MessageEvent, preview: RecordedPreview) => {
    const chatId = event.source.chatId; let removed = false;
    try { await pace(chatId); removed = (await adapter.remove(chatId, preview.id)).success; } catch { removed = false; }
    if (removed) { liveStreams.delete(chatId); return; }
    if (preview.text !== undefined && preview.text !== "") { try { await closeLiveStream(adapter, event, preview.id, preview.text, preview.mode); } catch { /* best effort */ } }
    liveStreams.delete(chatId);
  };
  // A reply that stopped early keeps what the stream showed (its final activity carries that text and the closing line) or
  // sends the line alone, so the user never meets silence; the admission is then delivered, so a restart does not repeat it.
  // `fixed` is Core's sentence for a failed or cancelled run: it ends the shown text after a blank line and its plain "Stopped:" or
  // "Cancelled:" label, or is sent alone with no label, in place of the incomplete line.
  const endIncomplete = async (event: MessageEvent, item: ChannelInboxItem<Payload>, reason: IncompleteReason, shown: string | undefined, fixed?: string) => {
    const adapter = adapterFor(item.payload.serviceUrl), chatId = event.source.chatId;
    // After a restart the stream's text is the recorded one, so the final activity still keeps it.
    const recorded = readReplyPreview(inbox, item), known = shown !== undefined && shown !== "" ? shown : recorded?.text;
    // The fixed reply is stored first, so a restart re-sends it without joining the run. Under kept text the sentence carries its
    // plain "Stopped:" or "Cancelled:" label, after a code block the kept text left open is closed (channelRunEnding), as the live
    // final does; alone it goes bare.
    if (fixed !== undefined) inbox.recordOutput(item, channelRunEnding(known, fixed, true), { ending: true });
    // A stream only the informative update opened shows no text: its final activity carries the no-answer line, so the reader sees one message.
    if ((known === undefined || known === "") && recorded !== undefined && Number(inbox.getCursor(item.channel, replyProgressKey(item)) ?? 0) === 0) {
      const line = incompleteLine(reason, false, fixed); let closed = false;
      try { closed = (await sendWithRetry(() => closeLiveStream(adapter, event, recorded.id, line, recorded.mode), { signal: closing.signal,
        maxAttempts: SEND_RETRY_FINAL_MAX_ATTEMPTS, retryAfterJitter: 0.1, maxAskedMs: FINAL_EDIT_MAX_WAIT_MS })).success; } catch { closing.signal.throwIfAborted(); }
      if (closed) {
        try { inbox.setCursor(item.channel, replyProgressKey(item), "1"); } catch { process.stderr.write("omega serve: channel reply progress not recorded\n"); }
        dropReplyPreview(inbox, item); inbox.deliver(item); active.delete(item.eventId); return;
      }
    }
    const told = await deliverIncomplete({ inbox, item, signal: closing.signal, reason, shown: known, fixed, markdown: true, maxLength: adapter.maxMessageLength,
      edit: (preview, text) => closeLiveStream(adapter, event, preview.id, text, preview.mode),
      send: async text => { await pace(chatId); return adapter.send(chatId, text, event.replyToMessageId); },
      // A draft that cannot take the line is replaced by a message with its text and the line, then removed.
      remove: preview => removeDraft(adapter, event, preview) });
    if (!told) throw fault(); // the admission stays for a retry
    inbox.deliver(item); active.delete(item.eventId);
  };
  const deliver = async (event: MessageEvent, key: string, output: unknown, notice = false, shown?: string) => {
    const item = deliveries.get(event);
    if (!item || item.threadKey !== key) throw fault();
    // A notice is a fixed reply for an admission that started no run; recovery re-sends it, never a run. A link-only part is
    // written as one markdown link named for the file and its kind, `[Open the visits image](url)`, which Teams shows as a hyperlink.
    const reply = notice ? inbox.recordNotice(item, String(output)) : inbox.recordOutput(item, output, { refuse: teamsFileRefusal, links: "described" }), adapter = adapterFor(item.payload.serviceUrl);
    // An empty reply ends like one that stopped early, unless it carries files, which go out on their own.
    if (!notice && reply === "" && inbox.outputFiles(item).length === 0) { await endIncomplete(event, item, "empty", shown); return; }
    // A message already handed over to PUT edits that shows the first chunk needs no closing write; a stream needs its final activity in every case.
    const recorded = readReplyPreview(inbox, item);
    const chatId = event.source.chatId, chunks = replyChunks(reply, text => chunkMessage(text, adapter.maxMessageLength));
    // A notice goes out as a plain final: no stream and no preview.
    if (notice) await sendReplyChunks({ inbox, item, platform: "Teams", signal: closing.signal, fail: fault, chunks, send: text => adapter.send(chatId, text, event.replyToMessageId),
      sendFile: file => adapter.sendFile!(chatId, file, event.replyToMessageId) });
    else await sendFinalOverPreview({ inbox, item, platform: "Teams", signal: closing.signal, fail: fault, chunks,
      unchanged: recorded?.mode === "put" ? recorded.text : undefined,
      // A stream opened by this process closes with its final activity; any other recorded message (restart) is edited by PUT.
      edit: (preview, text) => closeLiveStream(adapter, event, preview.id, text, preview.mode),
      remove: preview => removeDraft(adapter, event, preview),
      send: async text => { await pace(chatId); return adapter.send(chatId, text, event.replyToMessageId); },
      sendFile: async file => { await pace(chatId); return adapter.sendFile!(chatId, file, event.replyToMessageId); } });
    inbox.deliver(item); active.delete(item.eventId);
  };
  const enqueue = (key: string, task: () => Promise<void>) => {
    const work = (queues.get(key) ?? Promise.resolve()).then(task)
      .catch(() => { process.stderr.write("omega serve: Teams delivery failed\n"); }).finally(() => {
        jobs.delete(work); if (queues.get(key) === work) queues.delete(key);
      });
    jobs.add(work); queues.set(key, work);
  };
  const clientFor = (tenant: string, userId: string) => new StudioClient({
      baseUrl: `http://${options.upstream.host.includes(":") ? `[${options.upstream.host}]` : options.upstream.host}:${options.upstream.port}`, token: options.upstream.token,
      fetch: async (url, init) => {
        const method = init?.method ?? "GET", pathname = new URL(String(url)).pathname;
        const operation = findOperation(method.toLowerCase(), pathname), action = operation && serveActionOf(operation.operationId);
        if (!operation || !action) throw fault();
        // Join owns the admitted run until it ends or the server closes, and the preview stream until its reader closes it (its own
        // signal rides along, no deadline); other calls have a transport deadline.
        const streaming = operation.operationId === "streamRun";
        const signal = operation.operationId === "joinRun" ? closing.signal : streaming ? AbortSignal.any([closing.signal, ...(init?.signal ? [init.signal] : [])])
          : AbortSignal.any([closing.signal, AbortSignal.timeout(60_000)]);
        signal.throwIfAborted(); let onAbort!: () => void;
        try {
          const decision = await Promise.race([decideServeRequest(options.auth ?? {}, { ...action, operationId: operation.operationId, method, pathname,
            principal: { kind: "channel", id: `channel:teams:${tenant}:${userId}` } }),
            new Promise<never>((_resolve, reject) => { onAbort = () => reject(fault()); signal.addEventListener("abort", onAbort, { once: true }); })]);
          signal.throwIfAborted();
          // A denied preview stream is a refusal the reader does not retry; every other denial ends the call.
          if (!decision.allow && streaming) return new Response(null, { status: 403 });
          if (!decision.allow || (method === "POST" && options.draining())) throw fault();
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
            decide(options.auth, { kind: "channel", id: `channel:teams:${tenant}:${userId}` }, verb, path, sent), method, pathname, init?.body);
          return await fetch(url, { ...init, headers, redirect: "error", signal });
        } finally { signal.removeEventListener("abort", onAbort); }
      }
    });
  const stopped = () => options.stopped?.() === true;
  const approvals = createTeamsApprovals(config, { clientFor, adapterFor, deliver, join: async (client, runId, event) => {
      const item = deliveries.get(event);
      if (item === undefined) throw fault();
      const joined = await joinRun(client, runId, item);
      if (joined === undefined) await toolWaits(item);
      return joined;
    }, enqueue, draining: options.draining,
    unavailable: () => closing.signal.aborted, stopped });
  const WORKING = "Working…", WAITING = "Waiting for your approval.";
  // Replies being worked on: a close sends each of them one more cue, so the screen keeps changing through a restart.
  const working = new Set<{ readonly chatId: string; readonly serviceUrl: string }>();
  // The working cue of one reply: typing, refreshed whenever 2.5 s pass with no visible change (an accepted stream update or edit counts
  // as one; Teams shows typing for 3 s). Typing is a chat action, not a message: it takes nothing from the message bucket. Best effort and
  // never awaited by the run: a refused or failed call is logged once as one fixed line and the next one still goes; no message text,
  // token or platform error is kept. At most one call is in flight, and the cue ends after 2 minutes.
  const replyCue = (event: MessageEvent, serviceUrl: string) => {
    const entry = { chatId: event.source.chatId, serviceUrl };
    let ticker: CueTicker | undefined, ended = false, logged = false;
    const send = async () => {
      if (closing.signal.aborted || options.draining()) return false;
      let ok = false;
      try { ok = await adapterFor(serviceUrl).showTyping(entry.chatId); } catch { ok = false; }
      if (!ok && !logged) { logged = true; try { process.stderr.write("omega serve: Teams typing indicator failed\n"); } catch { /* the log is best effort */ } }
      return true;
    };
    return {
      /** Starts the cue; `sendFirst` false waits 2.5 s (the informative update was the first sign of life). */
      start(sendFirst: boolean) {
        if (config.indicators === false || ended || ticker !== undefined) return;
        working.add(entry); ticker = startCue({ send, sendFirst, signal: closing.signal });
      },
      change(kind: "text" | "cue" = "text") { ticker?.change(kind); },
      stop() { ended = true; ticker?.stop(); working.delete(entry); }
    };
  };
  type ReplyCue = ReturnType<typeof replyCue>;
  /** What one reply knows about its stream: the informative update's call (so no two stream calls overlap) and whether Teams refused streaming. */
  interface ReplyStream { opening: Promise<void>; refused: boolean; ended: boolean; throttled: number }
  interface ReplyWork { readonly cue: ReplyCue; readonly stream: ReplyStream; readonly streaming: boolean; readonly recorded: RecordedPreview | undefined }
  // The first sign of life: an informative update ("Working…") opens the stream before any content. A refusal means no stream for this
  // reply (the answer is then one message edited in place); a throttle or a lost call only means no informative update.
  const openInformative = async (item: ChannelInboxItem<Payload>, stream: ReplyStream): Promise<boolean> => {
    const { event, serviceUrl } = item.payload, chatId = event.source.chatId;
    try {
      await pace(chatId);
      const result = await adapterFor(serviceUrl).streamActivity(chatId, streamBody(event, WORKING, { type: "streaminfo", streamType: "informative", streamSequence: 1 }, "typing"));
      // A reply that ended before this call answered records nothing: its stream entry would be taken by the next reply in the chat.
      if (result.success && result.messageId !== undefined && !stream.ended) {
        liveStreams.set(chatId, { id: result.messageId, sequence: 1, openedAt: Date.now() });
        recordReplyPreview(inbox, item, { id: result.messageId, mode: "stream", text: "" });
        return true;
      }
      if (result.retryable !== true) stream.refused = true;
    } catch { /* best effort */ }
    return false;
  };
  // The reply so far as one Teams stream, updated every 1.5 s with the whole text (streamSequence + 1) while the text only grows; the
  // informative update opened it, else the first preview does. A rewrite, the stream's 9th minute, or a refused update hands the reply
  // over to ONE message edited in place: the stream closes with a final activity holding the newest text (PUT of the stream activity if
  // refused) and the edits continue by PUT. When no stream can be opened at all the first preview sends the one message. A throttle is
  // the engine's to wait out (Retry-After, 30 s in all); a refusal of every edit ends the previews, keeping the draft and the cue.
  // A message recorded before a restart is continued by PUT edits; a stream is never reopened or resumed.
  // Casing: the Teams docs' JSON examples use entity type "streaminfo" while their prose says "streamInfo"; the examples are copied.
  const showPreview = (client: StudioClient, item: ChannelInboxItem<Payload>, runId: string, work: ReplyWork): ReplyPreview => {
    const { event, serviceUrl } = item.payload, chatId = event.source.chatId, { cue, stream, recorded } = work;
    if (!work.streaming) return { shownId: () => undefined, mode: () => undefined, shown: () => "", refused: () => false, finish: async () => {} };
    const adapter = adapterFor(serviceUrl);
    const onPreview = async ({ text, extends: grows, mode, id }: { text: string; extends: boolean; id: string | undefined; mode: string | undefined }): Promise<ReplyPreviewResult> => {
      const body = text === "" ? "…" : text;
      await stream.opening;
      const opened = liveStreams.get(chatId);
      // The informative update opened a stream this reply has not shown text on yet: its first text is an update of it.
      if (id === undefined && opened !== undefined) { id = opened.id; mode = "stream"; }
      if (id === undefined) {
        if (!stream.refused) {
          await pace(chatId);
          const first = await adapter.streamActivity(chatId, streamBody(event, body, { type: "streaminfo", streamType: "streaming", streamSequence: 1 }, "typing"));
          if (first.success && first.messageId !== undefined) {
            liveStreams.set(chatId, { id: first.messageId, sequence: 1, openedAt: Date.now() });
            return { ...first, mode: "stream" };
          }
          // A throttled first update is waited out once (it resumes at Retry-After); throttled again, the first words go as one message instead.
          if (!first.success && first.retryable === true && (stream.throttled += 1) < 2) return first;
          stream.refused = true; // Teams does not stream this reply
        }
        await pace(chatId);
        const sent = await adapter.send(chatId, body, event.replyToMessageId);
        return sent.success && sent.messageId !== undefined ? { ...sent, mode: "put" } : sent;
      }
      const live = liveStreams.get(chatId);
      if (mode === "stream" && live !== undefined && live.id === id) {
        if (grows && Date.now() - live.openedAt < STREAM_LIFETIME_MS) {
          const sequence = live.sequence + 1;
          await pace(chatId);
          const sent = await adapter.streamActivity(chatId, streamBody(event, body, { type: "streaminfo", streamId: id, streamType: "streaming", streamSequence: sequence }, "typing"));
          if (sent.success) { live.sequence = sequence; stream.throttled = 0; return { ...sent, messageId: id, mode: "stream" }; }
          // The same rule for an update: waited out once at Retry-After; throttled again before any text shows, the stream closes with the
          // first words and the reply goes on by PUT edits, so the first words are on screen by Retry-After + 1.5 s.
          if (sent.retryable === true && (live.sequence > 1 || (stream.throttled += 1) < 2)) return sent;
        }
        const closed = await closeLiveStream(adapter, event, id, body);
        return closed.success ? { ...closed, messageId: id, mode: "put" } : closed;
      }
      await pace(chatId);
      const edited = await adapter.edit(chatId, id, body);
      // A stream recorded before a restart keeps its mode, so the final reply still closes it with a final activity.
      return edited.success ? { ...edited, messageId: id, mode: mode === "stream" ? "stream" : "put" } : edited;
    };
    return openReplyPreview({ client, runId, ...(recorded === undefined ? {} : { resume: { id: recorded.id, ...(recorded.mode === undefined ? {} : { mode: recorded.mode }),
      ...(recorded.text === undefined ? {} : { text: recorded.text }) } }), signal: closing.signal,
      interval: 1_500, maxLength: adapter.maxMessageLength,
      // Every accepted preview records the text the conversation shows, so a restart can still close the stream keeping it, and is a
      // visible change: the next cue is due 2.5 s after it.
      onPreview: async update => {
        let result: ReplyPreviewResult;
        try { result = await onPreview(update); } catch { result = { success: false }; }
        const id = result?.messageId ?? update.id;
        if (result?.success === true) {
          cue.change("text");
          if (id !== undefined) recordReplyPreview(inbox, item, { id, mode: result.mode ?? update.mode, text: update.text });
        }
        return result;
      } });
  };
  /** The run, or undefined when it waits for a decision on a tool call: its admission is taken up again after the decision. */
  const joinRun = (client: StudioClient, runId: string, item: ChannelInboxItem<Payload>) => joinChannelRun(client, runId, closing.signal, () => {
    active.delete(item.eventId);
    const current = inbox.get(item);
    if (current) schedule(current);
  });
  const toolWaits = (item: ChannelInboxItem<Payload>) => tellToolWait("Teams", async text => {
    await pace(item.payload.event.source.chatId);
    return adapterFor(item.payload.serviceUrl).send(item.payload.event.source.chatId, text, item.payload.event.replyToMessageId);
  });
  const run = async (item: ChannelInboxItem<Payload>) => {
    const { event, tenant, serviceUrl } = item.payload, key = item.threadKey, eventId = item.eventId, chatId = event.source.chatId;
    if (!config.allowedTenants.includes(tenant) || !config.allowedUsers.includes(event.source.userId) || !isTeamsServiceUrlAllowed(serviceUrl, config.allowedServiceHosts)) throw fault();
    closing.signal.throwIfAborted();
    deliveries.set(event, item);
    if (item.output !== undefined) { await deliver(event, key, item.output, item.runId === undefined && item.runAttempted !== true); return false; }
    // While the deployment is stopped, an admission that never attempted its run waits, unattempted, for the resume.
    if (stopHold.hold(inbox.get(item) ?? item)) { runControl.held(key, item.payload); return false; }
    const input = await readRunInput(event, item, key, serviceUrl);
    if (input === undefined) return false;
    // At most one open stream per conversation. Restart recovery sends proactively, where Teams does not stream: a recovered run only
    // continues a recorded message by PUT, and shows its cue first (within 0.2 s, before any text call).
    const recorded = readReplyPreview(inbox, item), recovered = item.runAttempted === true || item.runId !== undefined;
    const streaming = config.streaming !== false && !holders.has(chatId) && !(recovered && recorded === undefined);
    if (streaming) holders.add(chatId);
    const cue = replyCue(event, serviceUrl), stream: ReplyStream = { opening: Promise.resolve(), refused: false, ended: false, throttled: 0 };
    if (streaming && recorded === undefined && !recovered && config.indicators !== false) stream.opening = openInformative(item, stream).then(accepted => cue.start(!accepted));
    else cue.start(true);
    try { return await runOnThread(item, tenant, { cue, stream, streaming, recorded }, input); }
    finally { stream.ended = true; cue.stop(); if (streaming) { holders.delete(chatId); liveStreams.delete(chatId); } }
  };
  // Files are read only when a run is about to be POSTed: an admission whose run was already attempted is adopted (or dead-lettered)
  // by recovery and never starts a run, so it is joined without touching the files. A fresh admission whose files cannot be read
  // gets the fixed reply and no run, never a text-only run. This happens before any stream or cue opens: the refusal is a notice that
  // goes out as a plain final, with no stream and no preview.
  const readRunInput = async (event: MessageEvent, item: ChannelInboxItem<Payload>, key: string, serviceUrl: string): Promise<string | ContentPart[] | undefined> => {
    let input: string | ContentPart[] = event.text;
    const fresh = inbox.get(item);
    if (event.attachments !== undefined && fresh?.runId === undefined && fresh?.runAttempted === false) {
      const adapter = adapterFor(serviceUrl), serviceHost = new URL(serviceUrl).hostname;
      const parts = await readInboundFiles(event.attachments, { fetch: fileTransport, signal: closing.signal, limits: fileLimits,
        // Files come from `allowedFileHosts` (default: the Microsoft download hosts), and inline images from the activity's own service host.
        // Neither list is `allowedServiceHosts`, which also names where replies and the bot token go.
        allowed: url => url.hostname === serviceHost ? isTeamsAttachmentUrlAllowed(url.href, [serviceHost]) : isTeamsAttachmentUrlAllowed(url.href, fileHosts),
        // The bot token goes only to the host the verified activity names as its service, never to a file host.
        authorization: async url => { if (url.hostname !== serviceHost) throw fault(); return `Bearer ${await adapter.accessToken()}`; } });
      const usable = parts === undefined ? undefined : inboundRunInput(event.text, parts);
      if (usable === undefined || !runBodyFits(usable)) {
        // One fixed reply, committed like any notice, and no run; nothing about the file or the failure is echoed.
        await deliver(event, key, INBOUND_FILE_REFUSAL, true); return undefined;
      }
      input = usable;
    }
    return input;
  };
  const runOnThread = async (item: ChannelInboxItem<Payload>, tenant: string, work: ReplyWork, input: string | ContentPart[]) => {
    const { event } = item.payload, key = item.threadKey, eventId = item.eventId, chatId = event.source.chatId;
    const client = clientFor(tenant, event.source.userId);
    const metadata = { channelKey: key };
    const listed = await client.listThreads({ entry: config.entryId, metadata: JSON.stringify(metadata) });
    const thread = listed.threads[0] ?? await client.createThread({ entryId: config.entryId, metadata }, key);
    if (!thread.id || thread.entryId !== config.entryId || thread.metadata.channelKey !== key) throw fault();
    if (item.threadId !== undefined && item.threadId !== thread.id) throw fault();
    const started = await recoverChannelRun(client, inbox, item, { threadId: thread.id, entryId: config.entryId, input,
      idempotencyKey: createHash("sha256").update(JSON.stringify([key, eventId])).digest("hex"),
      startedBy: { channel: "Teams", userId: event.source.userId } });
    if (!started.id || started.entryId !== config.entryId || started.threadId !== thread.id) throw fault();
    runControl.running(key, started.id);
    const preview = showPreview(client, item, started.id, work);
    let joined;
    try { joined = await joinRun(client, started.id, item); } finally { await preview.finish(); }
    if (joined !== undefined && (joined.id !== started.id || joined.entryId !== config.entryId || joined.threadId !== thread.id)) throw fault();
    work.cue.stop();
    const adapter = adapterFor(item.payload.serviceUrl);
    if (joined === undefined || joined.status === "waiting" || joined.status === "interrupted") {
      // Close the stream with what it shows before the approval card; the reply after the decision posts fresh below it.
      const shown = preview.shownId(), live = liveStreams.get(chatId);
      if (shown !== undefined && preview.shown() !== "") { try { await closeLiveStream(adapter, event, shown, preview.shown()); } catch { /* best effort */ } }
      else if (live !== undefined && joined === undefined) { dropReplyPreview(inbox, item); await tellToolWait("Teams", text => closeLiveStream(adapter, event, live.id, text, "stream")); return true; }
      else if (live !== undefined) { try { await closeLiveStream(adapter, event, live.id, WAITING, "stream"); } catch { /* best effort */ } }
      dropReplyPreview(inbox, item);
    }
    if (joined === undefined) { await toolWaits(item); return true; }
    if (await approvals.post(client, joined, item.payload, key)) return true;
    // A run that waits for a decision with no card to post stays admitted, as before. Any other run that did not succeed ends the
    // shown text with the reply for a failed or cancelled run, which names its cause class and held files (channelRunText), or sends
    // it alone, else with the incomplete line.
    if (joined.status === "waiting" || joined.status === "interrupted") throw fault();
    // A cancelled run whose view names who stopped it says so; without that it keeps the standard cancelled reply.
    if (joined.status !== "succeeded") { await endIncomplete(event, item, "failed", preview.shown(), teamsCancelledText(joined) ?? channelRunText(joined.status, joined.output, channelRunFailure(joined))); return false; }
    await deliver(event, key, runReply(joined), false, preview.shown());
    return false;
  };
  const schedule = (item: ChannelInboxItem<Payload>) => {
    if (item.state !== "admitted" || active.has(item.eventId)) return;
    active.add(item.eventId);
    const release = runControl.begin(item.threadKey, item.payload);
    enqueue(item.threadKey, async () => {
      let waiting = false;
      try { waiting = await run(item); }
      catch (error) { redrive.failed(item); throw error; }
      finally { release(); if (!waiting) active.delete(item.eventId); }
    });
  };
  const stopHold = createChannelStopHold<Payload>(stopped, held => { const current = inbox.get(held); if (current) schedule(current); }, options.draining, Date.now, () => { runControl.resumedByCheck(); });
  // Run-control notices: a stop, an emergency stop and a resume post once in each conversation they concern, as a reply to its message.
  const runControl = createChannelRunControl<Payload>({ channel: "Teams", stopped, source: options.control,
    post: async (target, text) => {
      if (closing.signal.aborted) return;
      const adapter = adapterFor(target.serviceUrl);
      await pace(target.event.source.chatId);
      const sent = await adapter.send(target.event.source.chatId, channelPlainText(text), target.event.replyToMessageId);
      if (!sent.success) throw fault();
    },
    resumed: () => { stopHold.recheck(); } });
  const redrive = createChannelRedrive<Payload>(schedule, { inbox, draining: options.draining, stopped, hold: item => stopHold.hold(item) });
  for (const item of inbox.pending<Payload>("teams", installation)) schedule(item);
  const mount = {
    name: "channels-teams", matches: ({ method, pathname }) => method === "POST" && pathname === `/channels/teams/${config.entryId}`,
    access: () => "open",
    async handle(c) {
      const reply = (status: number, body: unknown) => c.sendJson(status, body, false, { ...c.cors });
      const chunks: Buffer[] = []; let size = 0;
      const timer = setTimeout(() => c.req.destroy(), 2_500); timer.unref();
      try {
        for await (const chunk of c.req.iterator({ destroyOnReturn: false })) {
          size += Buffer.byteLength(chunk);
          if (size > 200_000) { c.req.resume(); reply(413, { error: "Request too large" }); return; }
          chunks.push(Buffer.from(chunk));
        }
        clearTimeout(timer); // Body deadline only; a cold Microsoft signing-key lookup is separately bounded.
        if (!await verify(c.req.headers.authorization)) { reply(401, { error: "Invalid Teams authentication" }); return; }
        const raw = Buffer.concat(chunks).toString("utf8");
        const activity = JSON.parse(raw) as { type?: unknown; name?: unknown; value?: unknown; serviceUrl?: unknown;
          channelData?: { tenant?: { id?: unknown } }; conversation?: { tenantId?: unknown } } | null;
        if (activity?.type === "invoke" || activity?.value !== undefined) {
          const result = approvals.interact(raw);
          // A stopped deployment decides nothing: the card stays usable for a click after resume.
          if (result === "stopped") { reply(503, { error: "Deployment stopped" }); return; }
          if (activity?.type === "invoke" && activity.name === "adaptiveCard/action") {
            // Universal Actions require an invoke response, including for stale or refused clicks.
            reply(200, { statusCode: 200, type: "application/vnd.microsoft.activity.message",
              value: result === "accepted" ? "Approval decision received." : "This approval action is unavailable." });
          } else {
            const status = result === "unavailable" ? 503 : 200;
            reply(status, status === 200 ? { ok: true } : { error: "Server draining" });
          }
          return;
        }
        const event = decodeTeamsActivity(raw, config.appId);
        if (!event || !activity) { reply(200, { ok: true }); return; }
        const channelData = activity.channelData, conversation = activity.conversation;
        const channelTenant = channelData != null && Object.hasOwn(channelData, "tenant") ? channelData.tenant?.id : undefined;
        const conversationTenant = conversation != null && Object.hasOwn(conversation, "tenantId") ? conversation.tenantId : undefined;
        const tenant = channelTenant ?? conversationTenant;
        if (typeof tenant !== "string" || !config.allowedTenants.includes(tenant) || !config.allowedUsers.includes(event.source.userId) ||
          (channelTenant !== undefined && conversationTenant !== undefined && channelTenant !== conversationTenant)) { reply(403, { error: "Channel not permitted" }); return; }
        if (typeof activity.serviceUrl !== "string" || !isTeamsServiceUrlAllowed(activity.serviceUrl, config.allowedServiceHosts)) { reply(400, { error: "Invalid Teams service URL" }); return; }
        if (options.draining() || closing.signal.aborted) { reply(503, { error: "Server draining" }); return; }
        // Stopped with a known stop actor: the message is admitted and held, and answered once; without one it gets the 503.
        const holding = stopped() && runControl.holding();
        if (stopped() && !holding) { reply(503, { error: "Deployment stopped" }); return; }
        const eventId = createHash("sha256").update(JSON.stringify([tenant, event.source.chatId, event.messageId])).digest("hex");
        const key = createHash("sha256").update(JSON.stringify([config.deploymentId, "teams", tenant, config.entryId, event.source.chatId, event.source.threadId])).digest("hex");
        let item: ChannelInboxItem<Payload>;
        try { item = inbox.admit({ channel: "teams", installation, eventId, threadKey: key, payload: { event, tenant, serviceUrl: activity.serviceUrl } }); }
        catch { reply(503, { error: "Channel inbox unavailable" }); return; }
        reply(200, { ok: true });
        schedule(item);
        if (holding) runControl.heldReply(key, item.payload);
      } catch { c.req.resume(); if (!c.res.headersSent && !c.res.destroyed) reply(400, { error: "Invalid Teams request" }); }
      finally { clearTimeout(timer); }
    }
  } satisfies ServeMount;
  const settled = async () => { await Promise.all([...jobs]); await runControl.settled(); };
  return Object.assign(mount, { settled, close: async (graceMs: number) => {
    redrive.close(); stopHold.close(); runControl.close();
    // One typing cue per reply being worked on, before the mount closes, so the screen still changes while the restart takes its time.
    const cues = [...working].map(entry => { try { return adapterFor(entry.serviceUrl).showTyping(entry.chatId).catch(() => false); } catch { return Promise.resolve(false); } });
    if (cues.length > 0) {
      let wait: ReturnType<typeof setTimeout> | undefined;
      await Promise.race([Promise.all(cues), new Promise<void>(resolve => { wait = setTimeout(resolve, 1_000); wait.unref(); })]);
      clearTimeout(wait);
    }
    const timer = setTimeout(() => closing.abort(), graceMs); timer.unref();
    try { await settled(); } finally { clearTimeout(timer); closing.abort(); approvals.clear(); }
  } });
}

/** The cancel reply that names who stopped the run, as plain text (channelPlainText), or undefined without a control on the view. */
function teamsCancelledText(joined: { readonly status: unknown }): string | undefined {
  const text = channelCancelledText(joined.status, channelRunControl(joined));
  return text === undefined ? undefined : channelPlainText(text);
}
