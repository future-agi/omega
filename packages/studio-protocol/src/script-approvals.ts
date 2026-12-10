// Chat script approvals: a chat session that records orchestration scripts to this server registers a script that waits for
// a person as a pending approval (kind `orchestration-script`, id `osa-...`), so the Console and `omega approvals` see it
// beside the interrupt rows. These are the four request bodies the chat sends (register, wait, decide from its terminal
// card, withdraw) and their answers. Every parser refuses a key it does not name. The server does not run a script: it
// records the decision, and the chat process runs the script. Nothing here imports Node or `@omega/core`.

import type { ApprovalRecordV1 } from "./approvals.js";
import { approvalRefusalError, type ApprovalRefusalCode } from "./approvals.js";
import { StudioProtocolError } from "./errors.js";
import { STUDIO_DECISION_REASON_LIMIT } from "./interrupt.js";

/** A chat script approval id: `osa-` and 16 lowercase base32 characters (server-generated). */
export const SCRIPT_APPROVAL_ID_PATTERN = "^osa-[a-z2-7]{16}$";
/** A session nonce: base64url, 32 to 128 characters; the chat makes one per approval and the server keeps only its hash. */
export const SCRIPT_APPROVAL_NONCE_PATTERN = "^[A-Za-z0-9_-]{32,128}$";
/** The masked script text a record shows, at most this many UTF-8 bytes. */
export const SCRIPT_APPROVAL_TEXT_LIMIT = 16384;
/** Bounds every producer and consumer shares. `ttlMs` and `waitMs` are in milliseconds. */
export const SCRIPT_APPROVAL_LIMITS = {
  session: 200, thread: 200, label: 200, name: 500, ttlMinMs: 1000, ttlMaxMs: 86_400_000, waitMaxMs: 25_000
} as const;
/** Why a chat takes a script approval back. */
export const SCRIPT_APPROVAL_WITHDRAW_REASONS = ["chat_ended", "cancelled", "disconnected"] as const;
/** The decisions a chat's terminal card takes through the server. */
export const SCRIPT_APPROVAL_DECISIONS = ["approve", "deny"] as const;
/** Why a text cannot be shown. */
export const SCRIPT_APPROVAL_WITHHELD = ["too_large", "unmaskable"] as const;

/** What the record shows of the script: the terminal card's head line, size, the masked text (or why there is none) and a name. */
export interface ScriptApprovalSubjectInput {
  /** `Orchestration script · <bytes> bytes · <n> line|lines`; one line. */
  label: string;
  bytes: number;
  lines: number;
  /** The masked script text the `subjectSha256` covers; at most {@link SCRIPT_APPROVAL_TEXT_LIMIT} UTF-8 bytes. Exactly one of `text` and `textWithheld`. */
  text?: string;
  textWithheld?: (typeof SCRIPT_APPROVAL_WITHHELD)[number];
  name?: string;
}
/** Body of POST /studio/v1/script-approvals. */
export interface ScriptApprovalRegisterRequest {
  sessionId: string;
  sessionNonce: string;
  /** Lowercase hex sha256 of the exact script bytes. */
  subjectSha256: string;
  ttlMs: number;
  subject: ScriptApprovalSubjectInput;
  threadId?: string;
}
/** Body of POST /studio/v1/script-approvals/{approvalId}/wait. */
export interface ScriptApprovalWaitRequest { sessionNonce: string; subjectSha256: string; waitMs: number }
/** Body of POST /studio/v1/script-approvals/{approvalId}/decide: the chat's terminal card deciding through the server. */
export interface ScriptApprovalDecideRequest {
  sessionNonce: string;
  subjectSha256: string;
  decision: (typeof SCRIPT_APPROVAL_DECISIONS)[number];
  /** Required for deny. */
  reason?: string;
}
/** Body of POST /studio/v1/script-approvals/{approvalId}/withdraw. */
export interface ScriptApprovalWithdrawRequest { sessionNonce: string; reason: (typeof SCRIPT_APPROVAL_WITHDRAW_REASONS)[number] }

/** 201 of the register: the record as its owner reads it. */
export interface ScriptApprovalRegistered { approval: ApprovalRecordV1 }
/** 200 of the wait: the binding triple (id, nonce, sha) echoed, and how the record stands. */
export interface ScriptApprovalWaitResult {
  approvalId: string;
  sessionNonce: string;
  subjectSha256: string;
  status: ApprovalRecordV1["status"];
  resolution?: NonNullable<ApprovalRecordV1["resolution"]>;
  withdrawn?: NonNullable<ApprovalRecordV1["withdrawn"]>;
}
/** 200 of the terminal decide; `duplicate: true` when the same decision was already taken. */
export interface ScriptApprovalDecided { approval: ApprovalRecordV1; duplicate?: true }
/** 200 of the withdraw: the record as it stands. */
export interface ScriptApprovalWithdrawn { approval: ApprovalRecordV1 }

/** A validator's answer: the checked value, or the field it refused and why. */
export type ScriptApprovalParseResult<T> = { ok: true; value: T } | { ok: false; field: string; message: string };

type Refusal = { ok: false; field: string; message: string };
type Body = Record<string, unknown>;
const refuse = (field: string, message: string): Refusal => ({ ok: false, field, message });
const isObject = (value: unknown): value is Body =>
  typeof value === "object" && value !== null && !Array.isArray(value) && Object.getPrototypeOf(value) === Object.prototype;
const own = (body: Body, name: string): unknown => Object.hasOwn(body, name) ? body[name] : undefined;
const chars = (value: string): number => Array.from(value).length;
const utf8 = (value: string): number => new TextEncoder().encode(value).length;
const isText = (value: unknown, max: number): value is string => typeof value === "string" && chars(value) >= 1 && chars(value) <= max;
const oneLine = (value: string): boolean => !/[\u0000-\u001f\u007f\u2028\u2029]/u.test(value);
const isCount = (value: unknown): value is number => typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
const SHA = /^[0-9a-f]{64}$/, NONCE = /^[A-Za-z0-9_-]{32,128}$/, ID = /^osa-[a-z2-7]{16}$/;
const REGEXP_TEST = RegExp.prototype.test;
const regExpTest = (pattern: RegExp, value: string): boolean => Reflect.apply(REGEXP_TEST, pattern, [value]) as boolean;

/** Whether the value is a chat script approval id ({@link SCRIPT_APPROVAL_ID_PATTERN}). */
export function isScriptApprovalId(value: unknown): value is string { return typeof value === "string" && regExpTest(ID, value); }

function unknownKey(body: Body, allowed: readonly string[], prefix = ""): Refusal | undefined {
  const extra = Object.keys(body).find((name) => !allowed.includes(name));
  return extra === undefined ? undefined : refuse(`${prefix}${extra}`, `${prefix}${extra} is not a field of this body`);
}
function nonce(body: Body): Refusal | undefined {
  const value = own(body, "sessionNonce");
  return typeof value === "string" && NONCE.test(value) ? undefined : refuse("sessionNonce", "sessionNonce must be 32 to 128 base64url characters");
}
function sha(body: Body): Refusal | undefined {
  const value = own(body, "subjectSha256");
  return typeof value === "string" && SHA.test(value) ? undefined : refuse("subjectSha256", "subjectSha256 must be 64 lowercase hex characters");
}

function parseSubject(value: unknown): Refusal | ScriptApprovalSubjectInput {
  if (!isObject(value)) return refuse("subject", "subject must be an object");
  const extra = unknownKey(value, ["label", "bytes", "lines", "text", "textWithheld", "name"], "subject.");
  if (extra !== undefined) return extra;
  const [label, bytes, lines, text, withheld, name] =
    [own(value, "label"), own(value, "bytes"), own(value, "lines"), own(value, "text"), own(value, "textWithheld"), own(value, "name")];
  if (!isText(label, SCRIPT_APPROVAL_LIMITS.label) || !oneLine(label)) return refuse("subject.label", `subject.label must be one line of 1 to ${SCRIPT_APPROVAL_LIMITS.label} characters`);
  if (!isCount(bytes)) return refuse("subject.bytes", "subject.bytes must be a whole number, 0 or more");
  if (!isCount(lines)) return refuse("subject.lines", "subject.lines must be a whole number, 0 or more");
  if ((text === undefined) === (withheld === undefined)) return refuse("subject.text", "give exactly one of subject.text and subject.textWithheld");
  if (text !== undefined && (typeof text !== "string" || utf8(text) > SCRIPT_APPROVAL_TEXT_LIMIT)) {
    return refuse("subject.text", `subject.text must be a string of at most ${SCRIPT_APPROVAL_TEXT_LIMIT} UTF-8 bytes`);
  }
  if (withheld !== undefined && !SCRIPT_APPROVAL_WITHHELD.some((item) => item === withheld)) {
    return refuse("subject.textWithheld", `subject.textWithheld must be ${SCRIPT_APPROVAL_WITHHELD.join(" or ")}`);
  }
  if (name !== undefined && (!isText(name, SCRIPT_APPROVAL_LIMITS.name) || !oneLine(name))) {
    return refuse("subject.name", `subject.name must be one line of 1 to ${SCRIPT_APPROVAL_LIMITS.name} characters`);
  }
  return {
    label, bytes, lines,
    ...(text === undefined ? {} : { text: text as string }),
    ...(withheld === undefined ? {} : { textWithheld: withheld as NonNullable<ScriptApprovalSubjectInput["textWithheld"]> }),
    ...(name === undefined ? {} : { name: name as string })
  };
}

/** Checks the body of POST /studio/v1/script-approvals; refuses any key it does not name. */
export function parseScriptApprovalRegisterRequest(value: unknown): ScriptApprovalParseResult<ScriptApprovalRegisterRequest> {
  if (!isObject(value)) return refuse("$", "the body must be a JSON object");
  const body = value;
  const bad = unknownKey(body, ["sessionId", "sessionNonce", "subjectSha256", "ttlMs", "subject", "threadId"]);
  if (bad !== undefined) return bad;
  const sessionId = own(body, "sessionId");
  if (!isText(sessionId, SCRIPT_APPROVAL_LIMITS.session)) return refuse("sessionId", `sessionId must be 1 to ${SCRIPT_APPROVAL_LIMITS.session} characters`);
  const refused = nonce(body) ?? sha(body);
  if (refused !== undefined) return refused;
  const ttl = own(body, "ttlMs");
  if (!isCount(ttl) || ttl < SCRIPT_APPROVAL_LIMITS.ttlMinMs || ttl > SCRIPT_APPROVAL_LIMITS.ttlMaxMs) {
    return refuse("ttlMs", `ttlMs must be a whole number from ${SCRIPT_APPROVAL_LIMITS.ttlMinMs} to ${SCRIPT_APPROVAL_LIMITS.ttlMaxMs}`);
  }
  const subject = parseSubject(own(body, "subject"));
  if ("ok" in subject) return subject;
  const thread = own(body, "threadId");
  if (thread !== undefined && !isText(thread, SCRIPT_APPROVAL_LIMITS.thread)) return refuse("threadId", `threadId must be 1 to ${SCRIPT_APPROVAL_LIMITS.thread} characters`);
  return {
    ok: true,
    value: {
      sessionId, sessionNonce: own(body, "sessionNonce") as string, subjectSha256: own(body, "subjectSha256") as string, ttlMs: ttl, subject,
      ...(thread === undefined ? {} : { threadId: thread as string })
    }
  };
}

/** Checks the body of POST /studio/v1/script-approvals/{approvalId}/wait. */
export function parseScriptApprovalWaitRequest(value: unknown): ScriptApprovalParseResult<ScriptApprovalWaitRequest> {
  if (!isObject(value)) return refuse("$", "the body must be a JSON object");
  const body = value;
  const bad = unknownKey(body, ["sessionNonce", "subjectSha256", "waitMs"]) ?? nonce(body) ?? sha(body);
  if (bad !== undefined) return bad;
  const wait = own(body, "waitMs");
  if (!isCount(wait) || wait > SCRIPT_APPROVAL_LIMITS.waitMaxMs) return refuse("waitMs", `waitMs must be a whole number from 0 to ${SCRIPT_APPROVAL_LIMITS.waitMaxMs}`);
  return { ok: true, value: { sessionNonce: own(body, "sessionNonce") as string, subjectSha256: own(body, "subjectSha256") as string, waitMs: wait } };
}

/** Checks the body of POST /studio/v1/script-approvals/{approvalId}/decide. A deny's reason is checked by the server (a deny needs one). */
export function parseScriptApprovalDecideRequest(value: unknown): ScriptApprovalParseResult<ScriptApprovalDecideRequest> {
  if (!isObject(value)) return refuse("$", "the body must be a JSON object");
  const body = value;
  const bad = unknownKey(body, ["sessionNonce", "subjectSha256", "decision", "reason"]) ?? nonce(body) ?? sha(body);
  if (bad !== undefined) return bad;
  const decision = own(body, "decision");
  if (!SCRIPT_APPROVAL_DECISIONS.some((item) => item === decision)) return refuse("decision", "decision must be approve or deny");
  const reason = own(body, "reason");
  if (reason !== undefined && (typeof reason !== "string" || reason.length > STUDIO_DECISION_REASON_LIMIT)) {
    return refuse("reason", `reason must be a string of at most ${STUDIO_DECISION_REASON_LIMIT} characters`);
  }
  return {
    ok: true,
    value: {
      sessionNonce: own(body, "sessionNonce") as string, subjectSha256: own(body, "subjectSha256") as string,
      decision: decision as ScriptApprovalDecideRequest["decision"], ...(reason === undefined ? {} : { reason: reason as string })
    }
  };
}

/** Checks the body of POST /studio/v1/script-approvals/{approvalId}/withdraw. */
export function parseScriptApprovalWithdrawRequest(value: unknown): ScriptApprovalParseResult<ScriptApprovalWithdrawRequest> {
  if (!isObject(value)) return refuse("$", "the body must be a JSON object");
  const body = value;
  const bad = unknownKey(body, ["sessionNonce", "reason"]) ?? nonce(body);
  if (bad !== undefined) return bad;
  const reason = own(body, "reason");
  if (!SCRIPT_APPROVAL_WITHDRAW_REASONS.some((item) => item === reason)) return refuse("reason", `reason must be one of ${SCRIPT_APPROVAL_WITHDRAW_REASONS.join(", ")}`);
  return { ok: true, value: { sessionNonce: own(body, "sessionNonce") as string, reason: reason as ScriptApprovalWithdrawRequest["reason"] } };
}

/**
 * The refusal of an approvals route with the status this route answers: the same code, kind, cause and next step as
 * `approvalRefusalError`, with `status` (and `error`, when given) in place of the default. Chat script approvals answer a
 * withheld text's approve as 403 and a terminal deny without a reason as 400.
 */
export function scriptApprovalRefusalError(
  code: ApprovalRefusalCode, status: number, extra: Record<string, unknown> = {}, error?: StudioProtocolError["code"]
): StudioProtocolError {
  const made = approvalRefusalError(code, extra as never);
  return new StudioProtocolError(error ?? made.code, made.message, status, made.details);
}
