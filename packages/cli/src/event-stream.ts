import { settleRun } from "@omega/core/run-settlement";
import {
  redactSecretsInText, registerTraceEventDetailConsumer, screenToolResultSecrets,
  traceEventDetail, type JsonObject, type JsonValue, type ModelStreamEvent, type ModelUsage, type RunNoProgress, type TraceEvent
} from "@omega/core";
import { maskKnownSecretValuesInJson, printedErrorSecrets } from "./environment-variable-name.js";
import { OutputMaskStream } from "./output-mask-stream.js";
import { regExpExec, regExpReplace, regExpTester } from "./own-fields.js";

// The caller keeps partial BEGIN headers with ordinary pending text. Once a header
// is complete, keep only footer matching state, never an accumulating armor line.
class PrivateFrameScreen {
  private end = "";
  private pemTail = "";
  // For PGP, -1 means discard through LF; otherwise count matching columns on
  // this line, including an optional trailing CR. Undefined selects legacy PEM.
  private pgpColumn: number | undefined;

  get active(): boolean { return this.end !== ""; }

  push(text: string): string {
    let out = "";
    for (;;) {
      if (this.active) {
        if (this.pgpColumn !== undefined) {
          let i = 0;
          while (i < text.length) {
            if (this.pgpColumn === -1) {
              const lf = text.indexOf("\n", i);
              if (lf < 0) return out;
              this.pgpColumn = 0; i = lf + 1;
            } else if (text[i] === "\n") {
              if (this.pgpColumn >= this.end.length) {
                if (this.pgpColumn > this.end.length) out += "\r";
                break; // Preserve the delimiter line's ending in the public suffix.
              }
              this.pgpColumn = 0; i++;
            } else if (text[i] === this.end[this.pgpColumn] ||
                (this.pgpColumn === this.end.length && text[i] === "\r")) {
              this.pgpColumn++; i++;
            } else {
              this.pgpColumn = -1;
            }
          }
          if (i === text.length) return out;
          text = text.slice(i);
        } else {
          // PEM historically permits inline suffix text, unlike PGP armor.
          text = this.pemTail + text;
          const at = text.indexOf(this.end);
          if (at < 0) { this.pemTail = text.slice(1 - this.end.length); return out; }
          text = text.slice(at + this.end.length); this.pemTail = "";
        }
        this.end = ""; this.pgpColumn = undefined;
      }
      const header = regExpExec(/-----BEGIN ([A-Z ]*PRIVATE KEY|PGP PRIVATE KEY BLOCK)-----/, text);
      if (!header) return out + text;
      out += `${text.slice(0, header.index)}[redacted private key]`;
      this.end = `-----END ${header[1]}-----`;
      if (header[1] === "PGP PRIVATE KEY BLOCK") this.pgpColumn = -1;
      text = text.slice(header.index + header[0].length);
    }
  }
}

// The tool screen handles secret-named fields and spans in values; keys, labels and free text
// also cross this boundary. Never fall back to the original payload if a screen can't read it.
function screen(value: JsonValue): JsonValue {
  function freeText(text: string): string {
    const bearer = regExpReplace(redactSecretsInText(new PrivateFrameScreen().push(text)), /(\bBearer\s+)\S+/gi, "$1[redacted]");
    // Outside an Authorization header, distinguish HTTP Basic's encoded user:password
    // from ordinary prose such as "basic concepts".
    const basic = regExpReplace(bearer, /(\bBasic\s+)([A-Za-z0-9+/]+={0,2})/gi, (match, scheme, encoded) =>
      Buffer.from(encoded, "base64").includes(0x3a) ? `${scheme}[redacted]` : match);
    // Even a low-entropy bare password is sensitive. Leave quoted assignments to the
    // existing screens and stop at whitespace so the following prose stays visible.
    return regExpReplace(basic, /(\b(?:password|passwd)[ \t]*:[ \t]*)[^\s"']\S*/gi, "$1[redacted]");
  }
  function keysAndText(item: JsonValue): JsonValue {
    if (typeof item === "string") return freeText(item);
    if (Array.isArray(item)) return item.map(keysAndText);
    if (item !== null && typeof item === "object") {
      return Object.fromEntries(Object.entries(item).map(([key, child]) => [
        freeText(screenToolResultSecrets(key).value as string), keysAndText(child)
      ]));
    }
    return item;
  }
  try {
    return keysAndText(screenToolResultSecrets(withheldWhereKnown(value)).value); // r9: a string or key that holds a saved or known value is withheld whole before the armor and span cuts
  } catch {
    return "[redacted]";
  }
}

// A shape can straddle callbacks. Release complete words, keeping an unfinished token or
// credential context (e.g. an assignment, bearer header or PEM block) together for screening.
const credentialName = regExpTester(/authorization|\b(?:bearer|basic)\b|passw(?:or)?d|passwd|passphrase|pwd|token|credential|secret|(?:api|access|private|auth)[_-]?key/i);
const contextContinuation = regExpTester(/^(?:["'\\:=]+|(?:access|key)["'\\:=]*)$/i);
const awsId = regExpTester(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/);
const whitespace = regExpTester(/\s/);
const maxPending = 64 * 1024;

export function createEventStream(write: (line: string) => void, options: { approvals?: boolean; recordArguments?: boolean; refusalReason?: RefusalReason } = {}) {
  let root: string | undefined, traceId: string | undefined, sessionId: string | undefined, started = false, finished = false;
  let canBindRoot = true, completedBeforeTrace = false, respondedAt: string | undefined;
  let noProgress: JsonObject | undefined; let outputTruncation: JsonObject | undefined, outcome: TerminalOutcome | undefined;
  let unregister: (() => void) | undefined;
  const starts = new Map<string, number>();
  const callPermissions = new Map<string, { readonly requestId?: string; readonly grantId?: string }>();
  let secrets: ReturnType<typeof printedErrorSecrets> | undefined;
  let masker: OutputMaskStream | undefined, pending = "", sawAwsId = false, overflow = false;

  let frames = new PrivateFrameScreen(), rejectedAnswer: string | undefined, heldBack = "", heldBackCut = false;
  // The reply before was cut at the output limit: what is held back begins in the middle of a word, and is not printed.
  let heldAfterCut = false, heldText = false;
  // The text of the current reply, for an answer that was cut and is written again from its start: then only this reply counts.
  let reply: string[] = [];

  function emit(type: string, fields: JsonObject = {}, at = new Date().toISOString(), writer = write) {
    if (!finished) writer(`${JSON.stringify({ protocol: "omega-events/v1", type, at, ...maskKnownSecretValuesInJson(fields, "mask") })}\n`);
  }
  function delta(text: string) {
    if (!text) return;
    const priorId = sawAwsId;
    sawAwsId ||= awsId(text);
    // The tool screen recognizes a 40-character AWS secret after its ID, even on
    // a later line. Carry that one bit across otherwise independent records.
    if (priorId) text = regExpReplace(text, /(?<![A-Za-z0-9/+_-])[A-Za-z0-9/+][A-Za-z0-9/+=]{39}(?![A-Za-z0-9/+=_-])/g, "[redacted]");
    emit("model.delta", { text: screen(text) });
  }
  function resetText() {
    masker = undefined; frames = new PrivateFrameScreen(); pending = ""; sawAwsId = overflow = false;
  }
  function flushText() {
    const tail = masker?.flush() ?? "";
    delta(overflow ? "[redacted]" : frames.active ? pending + frames.push(tail) : frames.push(pending + tail));
    resetText();
  }
  function pushText(piece: string) {
    if (!piece || overflow) return;
    if (!masker) {
      secrets ??= printedErrorSecrets(undefined);
      masker = new OutputMaskStream({ always: secrets.spellings, triggers: [], gated: () => [], gatedFailClosed: () => secrets!.unreadable, placeholder: "[redacted]" });
    }
    const next = masker.push(piece);
    if (!frames.active && !whitespace(next)) pending += next;
    else {
      const text = frames.active ? pending + frames.push(next) : frames.push(pending + next);
      const gaps = /\s+/g;
      let safe = 0, from = 0, context = false;
      for (let gap = regExpExec(gaps, text); gap; gap = regExpExec(gaps, text)) {
        const word = text.slice(from, gap.index);
        context = credentialName(word) || (context && (!word || contextContinuation(word)));
        from = gaps.lastIndex;
        if (!context) safe = from;
      }
      // A partial PEM header has spaces inside it. Don't cut there before the
      // whole header can be handed to the frame screen on the next write.
      const header = regExpExec(/-----BEGIN [A-Z ]*$/, text.slice(0, safe));
      if (header) safe = header.index;
      delta(text.slice(0, safe)); pending = text.slice(safe);
    }
    if (pending.length > maxPending) { pending = ""; overflow = true; }
  }
  // Some streams have no completed callback. In that case the responded trace can
  // close the call, but only once we know no accepted held deltas will follow it.
  function flushResponse() {
    flushText();
    if (respondedAt !== undefined) emit("model.completed", {}, respondedAt);
    respondedAt = undefined;
    completedBeforeTrace = false;
  }
  function close() {
    unregister?.(); unregister = undefined;
    starts.clear(); flushResponse(); root = undefined; traceId = undefined;
    canBindRoot = false;
  }
  function ensureStarted() {
    if (!started) { emit("run.started", sessionId === undefined ? {} : { session_id: screen(sessionId) }); started = true; }
  }
  return { bindSession(id: string): void { sessionId = id; }, // run.started names this chat session, so a script can continue it
    beginAttempt(attempt: number): void {
      if (finished) return;
      close(); canBindRoot = true; outputTruncation = undefined;
      if (attempt > 1) { ensureStarted(); emit("run.retry", { attempt }); }
    },
    /** The answer was rejected and a second one is asked for in a new run: the lines that follow replace `first`. */
    askedAgain(first: string): void {
      if (finished) return;
      close(); canBindRoot = true; outputTruncation = undefined; rejectedAnswer = first; emit("model.retracted");
    },
    /** A request sent again inside the run that is going on: the same record as a new attempt, without a new run. */
    retried(attempt: number): void { if (!finished) { ensureStarted(); emit("run.retry", { attempt }); } },
    trace(event: TraceEvent): void {
      if (finished) return;
      if (event.kind === "run.started" && root === undefined && canBindRoot) {
        root = event.runId; traceId = event.traceId; heldAfterCut = false;
        unregister = registerTraceEventDetailConsumer(e => e.runId === root && e.traceId === traceId &&
          (e.kind === "tool.finished" || (e.kind === "tool.started" && options.recordArguments !== false)));
        if (!started) emit("run.started", { ...(sessionId === undefined ? {} : { session_id: screen(sessionId) }), run_id: screen(root), trace_id: screen(traceId) }, event.timestamp);
        started = true;
      }
      if (event.runId !== root || event.traceId !== traceId) return;
      const { kind, data, timestamp } = event;
      const field = (key: string) => Object.hasOwn(data, key) ? data[key] : undefined;
      const label = (key: string) => { const v = field(key); return typeof v === "string" ? screen(v) : undefined; };
      switch (kind) {
        case "model.requested": flushResponse(); heldBack = ""; heldText = false; reply = []; break;
        case "model.responded": heldBack = "";
          // A reply without text leaves a cut answer open.
          heldAfterCut = field("hasToolCalls") !== true && (field("outputTruncated") === true || (heldAfterCut && !heldText));
          if (!completedBeforeTrace) respondedAt = timestamp;
          completedBeforeTrace = false;
          break;
        case "tool.started": case "tool.finished": {
          if (kind === "tool.started") flushResponse();
          const call = field("callId"), name = label("name");
          const fields: Record<string, JsonValue> = {};
          if (name !== undefined) fields.name = name;
          if (typeof call === "string") fields.call_id = screen(call);
          if (kind === "tool.started") {
            if (typeof call === "string") starts.set(call, Date.parse(timestamp));
            const detail = options.recordArguments !== false ? traceEventDetail(event) : undefined;
            const args = detail && Object.hasOwn(detail, "arguments") ? detail.arguments : undefined;
            if (args !== undefined) fields.input = screen(args);
          } else {
            const d = traceEventDetail(event), ok = field("ok"), ms = field("durationMs");
            if (typeof ok === "boolean") fields.ok = ok; const reason = approvalRefusalReason(data, options.refusalReason); if (reason !== undefined) fields.reason = screen(reason);
            const resolvedPerm = typeof call === "string" ? callPermissions.get(call) : undefined;
            const permMeta = approvalPermissionFields(data);
            const permReqId = permMeta.requestId ?? resolvedPerm?.requestId;
            const permGrantId = permMeta.grantId ?? resolvedPerm?.grantId;
            if (permReqId !== undefined) fields.permission_request_id = screen(permReqId);
            if (permGrantId !== undefined) fields.permission_grant_id = screen(permGrantId);
            if (typeof call === "string") callPermissions.delete(call);
            const start = typeof call === "string" ? starts.get(call) : undefined;
            const duration = typeof ms === "number" ? ms : start !== undefined ? Date.parse(timestamp) - start : undefined;
            if (duration !== undefined && Number.isFinite(duration)) fields.duration_ms = screen(Math.max(0, duration));
            if (typeof call === "string") starts.delete(call);
            if (d && Object.hasOwn(d, "result") && d.result !== undefined) fields.output = screen(withoutScriptReason(d.result));
            const error = (d && Object.hasOwn(d, "error") ? d.error : undefined) ?? field("error");
            if (typeof error === "string") {
              const screenedError = String(screen(withoutScriptLines(error).refusal));
              fields.error = screenedError.length > 512 ? `${screenedError.slice(0, 512)}...` : screenedError;
            }
          }
          emit(kind, fields, timestamp); break;
        }
        case "tool.approval.requested": case "tool.approval.resolved": {
          const rawCall = field("callId"), meta = field("metadata");
          let reqId: string | undefined, grantId: string | undefined;
          if (kind === "tool.approval.resolved" && meta !== null && typeof meta === "object" && !Array.isArray(meta)) {
            const rec = meta as Record<string, unknown>;
            if (Object.hasOwn(rec, "permissionRequestId") && typeof rec.permissionRequestId === "string") reqId = rec.permissionRequestId;
            if (Object.hasOwn(rec, "permissionGrantId") && typeof rec.permissionGrantId === "string") grantId = rec.permissionGrantId;
            if (typeof rawCall === "string" && (reqId !== undefined || grantId !== undefined)) {
              callPermissions.set(rawCall, { ...(reqId !== undefined ? { requestId: reqId } : {}), ...(grantId !== undefined ? { grantId } : {}) });
            }
          }
          if (!options.approvals) break;
          const approval = label("approvalId"), name = label("toolName"), call = label("callId"), approved = field("approved");
          emit(kind === "tool.approval.requested" ? "approval.pending" : "approval.decided", {
            ...(approval !== undefined ? { approval_id: approval } : {}), ...(name !== undefined ? { name } : {}),
            ...(call !== undefined ? { call_id: call } : {}), ...(typeof approved === "boolean" ? { approved } : {}),
            ...(reqId !== undefined ? { permission_request_id: screen(reqId) } : {}),
            ...(grantId !== undefined ? { permission_grant_id: screen(grantId) } : {})
          }, timestamp); break;
        }
        case "run.finished": {
          const cut = field("outputTruncation");
          if (cut && typeof cut === "object" && !Array.isArray(cut) && Object.hasOwn(cut, "reason") &&
              (cut.reason === "byte_limit" || cut.reason === "output_limit")) {
            outputTruncation = { reason: cut.reason };
            if (Object.hasOwn(cut, "providerStopReason") && typeof cut.providerStopReason === "string") {
              outputTruncation.providerStopReason = screen(cut.providerStopReason);
            }
            if (cut.reason === "byte_limit") for (const key of ["limitBytes", "keptBytes", "originalBytes"] as const) {
              const n = Object.hasOwn(cut, key) ? cut[key] : undefined;
              if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) outputTruncation[key] = n;
            }
          }
          outcome = readTerminalOutcome(field("terminalOutcome")); close(); heldBack = ""; break;
        }
        case "run.failed": outcome = readTerminalOutcome(field("terminalOutcome")); close(); break;
      }
    },
    model(event: ModelStreamEvent): void {
      if (finished || root === undefined) return;
      if (event.kind === "model.stream.delta") {
        const text = contentToText(event.content);
        reply.push(text); pushText(text);
      } else if (event.kind === "model.stream.completed") {
        flushText(); emit("model.completed");
        completedBeforeTrace = respondedAt === undefined;
        respondedAt = undefined;
      } else if (event.kind === "model.stream.retracted") {
        const again = event.metadata?.reason === "output_truncation" && event.metadata.verdict === "replaced";
        if (again && reply.length === 0) return; // one row for all the cut replies
        resetText(); respondedAt = undefined; emit("model.retracted");
        if (again) { pushText(reply.join("")); flushText(); emit("model.completed"); }
        reply = [];
      }
    },
    turn(usage?: ModelUsage, costUsd?: number): void {
      if (!started) return;
      const counts: JsonObject = {};
      if (usage) for (const key of ["inputTokens", "outputTokens", "totalTokens", "reasoningTokens", "cacheReadInputTokens", "cacheWriteInputTokens", "cacheWrite1hInputTokens", "compactionOutputTokens"] as const) {
        const n = Object.hasOwn(usage, key) ? usage[key] : undefined;
        if (typeof n === "number" && Number.isSafeInteger(n) && n >= 0) counts[key] = n;
      }
      emit("turn.completed", {
        ...(Object.keys(counts).length ? { usage: counts } : {}),
        ...(typeof costUsd === "number" && Number.isFinite(costUsd) ? { cost_usd: screen(costUsd) } : {})
      });
    },
    finish(status: "completed" | "failed" | "interrupted", output?: string, error?: string, writeFinal?: (line: string) => void, structuredOutput?: JsonObject, delivery?: import("./chat/project-verification.js").RunDelivery): void {
      if (finished) return;
      ensureStarted(); close();
      // No second answer took its place: the first one is the text of this run again.
      if (status !== "completed" && rejectedAnswer !== undefined) { emit("model.retracted"); pushText(rejectedAnswer); flushText(); emit("model.completed"); } else if (status === "failed" && heldBack !== "" && !heldAfterCut) { pushText(heldBack); flushText(); } // broke off: no model.completed
      const evidence = delivery ?? { settlement: settleRun({
        ...(output === undefined ? {} : { text: output }), failed: status === "failed", deadline: status === "interrupted",
      }), serviceLeases: [] };
      emit("run.finished", { status, ...(screen(evidence as unknown as JsonObject) as JsonObject), ...(outcome !== undefined && outcome !== "completed_with_output" ? { outcome } : {}), ...(status === "completed" && outputTruncation !== undefined ? { outputTruncation } : {}), ...(output !== undefined ? { output: screen(output) } : {}), ...(error !== undefined ? { error: screen(error) } : {}), ...(noProgress !== undefined ? { noProgress: screen(noProgress) } : {}), ...(structuredOutput !== undefined ? { structured_output: screen(structuredOutput) } : {}) }, undefined, writeFinal);
      finished = true;
    },
    close,
    /** Why the turn was stopped before it finished, for `run.finished`: the same field as in the `--json` record. */
    notFinished({ message, repeatedCall }: RunNoProgress): void { noProgress = { message, ...(repeatedCall !== undefined ? { repeatedCall: { ...repeatedCall } } : {}) }; },
    /**
     * An answer the runtime may still send back: not printed. When the run fails while it comes, `finish` prints the
     * last part that came. A whole draft is dropped here, because a check may have refused it.
     */
    heldBack(event: ModelStreamEvent): void {
      if (event.kind === "model.stream.completed") heldBack = "";
      if (event.kind === "model.stream.retracted") { heldBackCut = true; heldText = false; }
      if (event.kind !== "model.stream.delta") return;
      const text = contentToText(event.content);
      if (text.length === 0) return;
      heldBack = heldBackCut ? text : heldBack + text;
      heldBackCut = false;
      heldText ||= text.trim() !== "";
    }
  };
}

/**
 * r9: `value` with each string, number and object key that holds a saved or known value withheld whole as
 * [redacted] (maskKnownSecretValuesInJson's values and spellings, one read for the whole value), before screen()'s
 * armor and span screens cut anything, so no cut keeps a piece of one; every other string, number and key is given to
 * the screens as it is, so their name and shape evidence is the same as without a known value.
 */
function withheldWhereKnown(value: JsonValue): JsonValue {
  const keys: string[] = [];
  const gather = (item: JsonValue): void => {
    if (Array.isArray(item)) item.forEach(gather);
    else if (item !== null && typeof item === "object") for (const [key, child] of Object.entries(item)) { keys.push(key); gather(child as JsonValue); }
  };
  gather(value);
  const [masked, maskedKeys] = maskKnownSecretValuesInJson([value, keys], "keep") as [JsonValue, string[]];
  let next = 0;
  const pick = (raw: JsonValue, seen: JsonValue): JsonValue => {
    if (Array.isArray(raw)) return raw.map((item, index) => pick(item, (seen as JsonValue[])[index] as JsonValue));
    if (raw !== null && typeof raw === "object") {
      return Object.fromEntries(Object.entries(raw).map(([key, child]) => {
        const shown = maskedKeys[next++] === key ? key : "[redacted]";
        return [shown, pick(child as JsonValue, (seen as JsonObject)[key] as JsonValue)];
      }));
    }
    return seen === raw ? raw : "[redacted]";
  };
  return pick(value, masked);
}

/** The code a `tool.finished` line carries as `reason` for a call refused at the approval gate (`omega run` has no approval prompt), by the tool's name. */
type RefusalReason = (toolName: string) => string | undefined;

/** `refusalReason` of the tool, for a `tool.finished` event with `ok: false` and `approval.approved: false`; otherwise `undefined`. */
function approvalPermissionFields(data: JsonObject): { readonly requestId?: string; readonly grantId?: string; readonly status?: string } {
  const approval = Object.hasOwn(data, "approval") ? data.approval : undefined;
  if (approval === null || typeof approval !== "object" || Array.isArray(approval)) return {};
  const meta = Object.hasOwn(approval, "metadata") ? approval.metadata : undefined;
  if (meta === null || typeof meta !== "object" || Array.isArray(meta)) return {};
  const requestId = Object.hasOwn(meta, "permissionRequestId") && typeof meta.permissionRequestId === "string" ? meta.permissionRequestId : undefined;
  const grantId = Object.hasOwn(meta, "permissionGrantId") && typeof meta.permissionGrantId === "string" ? meta.permissionGrantId : undefined;
  const status = Object.hasOwn(meta, "permissionStatus") && typeof meta.permissionStatus === "string" ? meta.permissionStatus : undefined;
  return { ...(requestId !== undefined ? { requestId } : {}), ...(grantId !== undefined ? { grantId } : {}), ...(status !== undefined ? { status } : {}) };
}

function approvalRefusalReason(data: JsonObject, refusalReason: RefusalReason | undefined): string | undefined {
  const approval = Object.hasOwn(data, "approval") ? data.approval : undefined, name = Object.hasOwn(data, "name") ? data.name : undefined;
  const refused = data.ok === false && approval !== null && typeof approval === "object" && !Array.isArray(approval) && approval.approved === false;
  if (!refused || typeof name !== "string") return undefined;
  const perm = approvalPermissionFields(data);
  const args = Object.hasOwn(data, "arguments") && data.arguments !== null && typeof data.arguments === "object" && !Array.isArray(data.arguments)
    ? data.arguments as JsonObject
    : undefined;
  const target = args === undefined ? undefined : ["path", "from", "to"].map((key) => args[key]).find((value): value is string => typeof value === "string");
  const suffix = target === undefined ? "" : ` (${target})`;
  if (perm.requestId !== undefined) {
    const status = Object.hasOwn(perm, "status") ? perm.status : undefined;
    return `${status === "rejected" || status === "expired" ? "MCP_APPROVAL_REJECTED" : "MCP_APPROVAL_REQUESTED"}${suffix}`;
  }
  const reason = typeof approval.reason === "string" ? approval.reason : refusalReason?.(name);
  return reason === undefined ? undefined : `${reason}${suffix}`;
}

// Imported last (hoisted) so the lines above keep their numbers.
import { contentToText } from "./chat/utils.js";
import { withoutScriptLines } from "./chat/approval-decline-copy.js";

/** The content of a refused call without the lines its reason has for a script: `omega chat` prints those on stderr. */
function withoutScriptReason(result: JsonValue): JsonValue {
  if (result === null || typeof result !== "object" || Array.isArray(result)) return result;
  const reason = Object.hasOwn(result, "reason") ? (result as JsonObject).reason : undefined;
  return typeof reason === "string" ? { ...result, reason: withoutScriptLines(reason).refusal } : result;
}
import { readTerminalOutcome, type TerminalOutcome } from "@omega/core";
