import {
  redactSecretsInText, registerTraceEventDetailConsumer, screenToolResultSecrets,
  traceEventDetail, type JsonObject, type JsonValue, type ModelStreamEvent, type ModelUsage, type TraceEvent
} from "@omega/core";
import { hiddenKeyShapes, knownStartAtCut, knownValueStream, maskKnownSecretValuesInJson, pieceMasker, printedErrorSecrets, type JsonText, type KnownValueStream } from "./environment-variable-name.js";
// Known values are hidden by environment-variable-name.ts.
import { ownField, regExpExec, regExpReplace, regExpTester } from "./own-fields.js";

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
      out += text.slice(0, header.index) + "[redacted private key]";
      this.end = `-----END ${header[1]}-----`;
      if (header[1] === "PGP PRIVATE KEY BLOCK") this.pgpColumn = -1;
      text = text.slice(header.index + header[0].length);
    }
  }
}

// The tool screen handles secret-named fields and spans in values; keys, labels and free text
// also cross this boundary. Never fall back to the original payload if a screen can't read it.
function screen(value: JsonValue, from: JsonText = "field"): JsonValue {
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
    return keysAndText(screenToolResultSecrets(withheldWhereKnown(value, from)).value); // r9: a string or key that holds a saved or known value is withheld whole before the armor and span cuts
  } catch {
    return "[redacted]";
  }
}

// A shape can straddle callbacks. Release complete words, keeping an unfinished token or
// credential context (e.g. an assignment, bearer header or PEM block) together for screening.
const credentialName = regExpTester(/authorization|\b(?:bearer|basic)\b|passw(?:or)?d|passwd|passphrase|pwd|token|credential|secret|(?:api|access|private|auth)[_-]?key/i);
const contextContinuation = regExpTester(/^(?:["'\\:=]+|(?:access|key)["'\\:=]*)$/i);
const awsId = regExpTester(/\b(?:AKIA|ASIA)[0-9A-Z]{16}\b/);
const whitespace = regExpTester(/[^\S\ufeff\u2028\u2029]/); // an invisible character does not end a word: a key can have one inside
const maxPending = 64 * 1024;

export function createEventStream(write: (line: string) => void, options: { approvals?: boolean; recordArguments?: boolean; refusalReason?: RefusalReason } = {}) {
  let root: string | undefined, traceId: string | undefined, sessionId: string | undefined, started = false, finished = false;
  let canBindRoot = true, completedBeforeTrace = false, respondedAt: string | undefined;
  let outputTruncation: JsonObject | undefined, outcome: TerminalOutcome | undefined, stopReason: string | undefined; // outcome: how the runtime says the run ended; stopReason: why the run ended early, when it did
  let unregister: (() => void) | undefined;
  const warnings: JsonObject[] = [];
  const starts = new Map<string, number>();
  const callPermissions = new Map<string, { readonly requestId?: string; readonly grantId?: string }>();
  let secrets: ReturnType<typeof printedErrorSecrets> | undefined;
  let masker: ReturnType<typeof pieceMasker> | undefined, pending = "", sawAwsId = false, overflow = false;
  // A reply cut at the output limit goes on in the next one, so what is held at its end is screened together with what follows it.
  // `raw` is the reply as it came, with the cut ones before it; `cutRaw` is the cut ones alone, one text each, to hold the same again when the next one is sent again.
  let endedAt: string | undefined, goesOn = false, raw: string[] = [], cutRaw: string[] | undefined, replaying = false;
  // Set when a cut reply ended in the start of a known value: the answer passes through it.
  let afterCut: KnownValueStream | undefined;

  let frames = new PrivateFrameScreen(), rejectedAnswer: string | undefined, heldBack = "", heldBackCut = false;
  // The reply before was cut at the output limit: what is held back begins in the middle of a word, and is not printed.
  let heldAfterCut = false, heldText = false;

  function emit(type: string, fields: JsonObject = {}, at = new Date().toISOString(), writer = write) {
    if (!finished) writer(JSON.stringify({ protocol: "omega-events/v1", type, at, ...maskKnownSecretValuesInJson(fields, "mask", type === "model.delta" ? "piece" : "field") }) + "\n");
  }
  function delta(text: string) {
    if (!text) return;
    const priorId = sawAwsId;
    sawAwsId ||= awsId(text);
    // The tool screen recognizes a 40-character AWS secret after its ID, even on
    // a later line. Carry that one bit across otherwise independent records.
    if (priorId) text = regExpReplace(text, /(?<![A-Za-z0-9/+_-])[A-Za-z0-9/+][A-Za-z0-9/+=]{39}(?![A-Za-z0-9/+=_-])/g, "[redacted]");
    if (!replaying) emit("model.delta", { text: screen(text, "piece") });
  }
  function resetText() {
    masker = undefined; frames = new PrivateFrameScreen(); pending = ""; raw = []; cutRaw = afterCut = undefined; sawAwsId = overflow = goesOn = false;
  }
  function flushText() {
    const rest = afterCut?.end() ?? "";
    afterCut = undefined;
    mask(rest);
    const tail = masker?.flush() ?? "";
    delta(overflow ? "[redacted]" : frames.active ? pending + frames.push(tail) : frames.push(pending + tail));
    resetText();
  }
  function pushText(piece: string) {
    if (!piece) return;
    raw.push(piece);
    mask(afterCut === undefined ? piece : afterCut.push(piece));
  }
  /** The reply that ended was cut: what is held at its end is the end of a cut text, in the next reply and at the end of the run. */
  function keepCut() {
    const cut = cutRaw ?? [];
    goOnWith([...cut, raw.slice(cut.length).join("")].filter((reply) => reply !== ""));
  }
  /** The next reply goes on with the cut ones in `replies`, whose text is sent already. */
  function goOnWith(replies: string[]) {
    resetText();
    let before = "", known: KnownValueStream | undefined;
    for (const reply of replies) if (knownStartAtCut(before += reply) !== "") known = knownValueStream();
    replaying = true;
    for (const reply of replies) { mask(known === undefined ? reply : known.push(reply)); known?.cut(); }
    replaying = false;
    raw = [...replies]; cutRaw = replies; afterCut = known;
  }
  function mask(piece: string) {
    if (!piece || overflow) return;
    if (!masker) {
      secrets ??= printedErrorSecrets(undefined);
      masker = pieceMasker(secrets);
    }
    const next = masker.push(piece);
    if (!frames.active && !whitespace(next)) pending += next;
    else {
      const text = frames.active ? pending + frames.push(next) : frames.push(pending + next);
      const gaps = /[^\S\ufeff\u2028\u2029]+/g;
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
  // Only the trace event of a live reply says that it was cut, and it follows the completed callback.
  function endReply(cut = false) {
    if (endedAt === undefined) return;
    const at = endedAt;
    endedAt = undefined;
    if (!cut) flushText();
    goesOn = cut;
    emit("model.completed", {}, at);
  }
  // Some streams have no completed callback. In that case the responded trace can
  // close the call, but only once we know no accepted held deltas will follow it.
  function flushResponse() {
    endReply();
    if (goesOn) keepCut(); else flushText();
    goesOn = false;
    if (respondedAt !== undefined) emit("model.completed", {}, respondedAt);
    respondedAt = undefined;
    completedBeforeTrace = false;
  }
  function close() {
    unregister?.(); unregister = undefined;
    starts.clear(); if (goesOn) keepCut();
    goesOn = false; flushResponse(); root = undefined; traceId = undefined;
    canBindRoot = false;
  }
  function ensureStarted() {
    if (!started) { emit("run.started", sessionId === undefined ? {} : { session_id: screen(sessionId, "id") }); started = true; }
  }
  return { bindSession(id: string): void { sessionId = id; }, // run.started names this chat session, so a script can continue it
    beginAttempt(attempt: number): void {
      if (finished) return;
      close(); canBindRoot = true; outputTruncation = stopReason = undefined;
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
        if (!started) emit("run.started", { ...(sessionId === undefined ? {} : { session_id: screen(sessionId, "id") }), run_id: screen(root, "id"), trace_id: screen(traceId, "id") }, event.timestamp);
        started = true;
      }
      if (event.runId !== root || event.traceId !== traceId) return;
      const { kind, data, timestamp } = event;
      const field = (key: string) => Object.hasOwn(data, key) ? data[key] : undefined;
      const label = (key: string) => { const v = field(key); return typeof v === "string" ? screen(v, key.endsWith("Id") ? "id" : "field") : undefined; };
      switch (kind) {
        case "model.requested": flushResponse(); heldBack = ""; heldText = false; break;
        case "model.responded": heldBack = "";
          // A reply without text leaves a cut answer open: the next call goes on with it.
          endReply(field("hasToolCalls") === false &&
            (field("outputTruncated") === true || (cutRaw !== undefined && raw.slice(cutRaw.length).join("").trim() === "")));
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
          if (typeof call === "string") fields.call_id = screen(call, "id");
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
            if (permReqId !== undefined) fields.permission_request_id = screen(permReqId, "id");
            if (permGrantId !== undefined) fields.permission_grant_id = screen(permGrantId, "id");
            if (typeof call === "string") callPermissions.delete(call);
            const start = typeof call === "string" ? starts.get(call) : undefined;
            const duration = typeof ms === "number" ? ms : start !== undefined ? Date.parse(timestamp) - start : undefined;
            if (duration !== undefined && Number.isFinite(duration)) fields.duration_ms = screen(Math.max(0, duration));
            if (typeof call === "string") starts.delete(call);
            if (d && Object.hasOwn(d, "result") && d.result !== undefined) fields.output = screen(d.result);
            const error = (d && Object.hasOwn(d, "error") ? d.error : undefined) ?? field("error");
            if (typeof error === "string") {
              const screenedError = String(screen(error));
              fields.error = screenedError.length > 512 ? `${textStart(screenedError, 512)}...` : screenedError;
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
            ...(reqId !== undefined ? { permission_request_id: screen(reqId, "id") } : {}),
            ...(grantId !== undefined ? { permission_grant_id: screen(grantId, "id") } : {})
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
      // A JSON answer written again in full: it names the cut replies, which rows cannot, so the first one stands for all.
      const replaced = event.kind === "model.stream.retracted" && event.metadata?.verdict === "replaced";
      if (replaced && !cutRaw?.length) return;
      if (!replaced) endReply();
      if (event.kind === "model.stream.delta") {
        if (typeof event.content === "string") pushText(event.content);
        else if (Array.isArray(event.content)) for (const part of event.content) if (part.type === "text") pushText(part.text);
      } else if (event.kind === "model.stream.completed") {
        endedAt = new Date().toISOString();
        completedBeforeTrace = respondedAt === undefined;
        if (!completedBeforeTrace) endReply();
        respondedAt = undefined;
      } else if (event.kind === "model.stream.retracted") {
        const reason = event.metadata === undefined ? undefined : ownField(event.metadata, "reason");
        const before = cutRaw ?? [], own = replaced ? raw.slice(before.length) : [];
        resetText(); respondedAt = undefined; emit("model.retracted", typeof reason === "string" ? { reason: screen(reason) } : {});
        if (replaced) own.forEach(pushText); // this reply is the whole answer, without the held end of the cut one
        else if (before.length > 0) goOnWith(before);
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
    /** Something the run could not keep (`session_not_saved`, `memory_not_saved`): one `run.warning` line before `run.finished`. */
    warn(code: string, message: string): void {
      warnings.push({ code, message });
    },
    finish(status: "completed" | "failed" | "interrupted", output?: string, error?: string, writeFinal?: (line: string) => void, structuredOutput?: JsonObject): void {
      if (finished) return;
      ensureStarted(); close();
      // No second answer took its place: the first one is the text of this run again.
      if (status !== "completed" && rejectedAnswer !== undefined) { emit("model.retracted"); pushText(rejectedAnswer); flushText(); emit("model.completed"); } else if (status === "failed" && heldBack !== "" && !heldAfterCut) { pushText(heldBack); flushText(); } // broke off: no model.completed
      for (const warning of warnings.splice(0)) emit("run.warning", { code: warning.code!, message: screen(warning.message!) });
      emit("run.finished", { status, ...(outcome !== undefined && outcome !== "completed_with_output" ? { outcome } : {}), ...(stopReason !== undefined ? { stop_reason: stopReason } : {}), ...(status === "completed" && outputTruncation !== undefined ? { outputTruncation } : {}), ...(output !== undefined ? { output: screen(output) } : {}), ...(error !== undefined ? { error: screen(error) } : {}), ...(structuredOutput !== undefined ? { structured_output: screen(structuredOutput) } : {}) }, undefined, writeFinal);
      finished = true;
    },
    /** What ended the run before the model was done (RunOutput.stopReason, or a CLI limit); run.finished carries it. */
    stopped(reason: string | undefined): void {
      stopReason = reason;
    },
    close,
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
function withheldWhereKnown(value: JsonValue, from: JsonText): JsonValue {
  const keys: string[] = [];
  const gather = (item: JsonValue): void => {
    if (Array.isArray(item)) item.forEach(gather);
    else if (item !== null && typeof item === "object") for (const [key, child] of Object.entries(item)) { keys.push(key); gather(child as JsonValue); }
  };
  gather(value);
  const [masked, maskedKeys] = maskKnownSecretValuesInJson([value, keys], "keep", from) as [JsonValue, string[]];
  let next = 0;
  const pick = (raw: JsonValue, seen: JsonValue): JsonValue => {
    if (Array.isArray(raw)) return raw.map((item, index) => pick(item, (seen as JsonValue[])[index] as JsonValue));
    if (raw !== null && typeof raw === "object") {
      return Object.fromEntries(Object.entries(raw).map(([key, child]) => {
        const shown = maskedKeys[next++] === key ? key : "[redacted]";
        return [shown, pick(child as JsonValue, (seen as JsonObject)[key] as JsonValue)];
      }));
    }
    return seen === raw ? typeof raw === "string" ? hiddenKeyShapes(raw, redactSecretsInText) : raw : "[redacted]";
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
  if (perm.requestId !== undefined) {
    const status = Object.hasOwn(perm, "status") ? perm.status : undefined;
    return status === "rejected" || status === "expired" ? "MCP_APPROVAL_REJECTED" : "MCP_APPROVAL_REQUESTED";
  }
  return refusalReason?.(name);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { contentToText } from "./chat/utils.js";
import { textStart } from "./society/text-start.js";
import { readTerminalOutcome, type TerminalOutcome } from "@omega/core";
