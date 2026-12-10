// Feedback on a stored run, over the server's studio-run-feedback/1 routes: create, list and delete. The checks here
// run before anything is sent and follow the server's own rules, so a bad field is named on the caller's side.
import type { JsonValue } from "@omega/core";
import { RemoteAgentError } from "./errors.js";

/** One judgement on a run: `key` and at least one of `score`, `value`, `comment` or `correction`. */
export interface RemoteRunFeedbackRequest {
  /** A letter or digit, then letters, digits and `. _ : -`; at most 128 characters. */
  readonly key: string;
  /** A finite number or a boolean; `null` is the same as leaving it out. */
  readonly score?: number | boolean | null;
  readonly value?: string | number | boolean;
  /** 1 to 10,000 characters. */
  readonly comment?: string;
  /** Any JSON that serialises to at most 64 KiB. */
  readonly correction?: JsonValue;
}

/** A stored feedback item. Fields the caller did not send are null. */
export interface RemoteRunFeedback {
  readonly protocol: "studio-run-feedback/1";
  readonly id: string;
  readonly runId: string;
  readonly key: string;
  readonly score: number | boolean | null;
  readonly value: string | number | boolean | null;
  readonly comment: string | null;
  readonly correction: JsonValue;
  readonly source: "api" | "studio" | "eval";
  readonly actor: string;
  readonly createdAt: string;
  /** Whether the calling identity wrote the item, so it may delete it. */
  readonly mine?: boolean;
}

/** A page of a run's feedback, newest first; `nextCursor` is null on the last page. */
export interface RemoteRunFeedbackList {
  readonly protocol: "studio-run-feedback/1";
  readonly feedback: readonly RemoteRunFeedback[];
  readonly nextCursor: string | null;
}

/** The answer to a delete. */
export interface RemoteRunFeedbackDeleted {
  readonly protocol: "studio-run-feedback/1";
  readonly id: string;
  readonly runId: string;
  readonly deleted: true;
}

/** Options of a write: a key that makes a repeated call apply once, and a signal that stops this request. */
export interface RemoteRunFeedbackWriteOptions {
  readonly idempotencyKey?: string;
  readonly signal?: AbortSignal;
}

/** The query of a list: an exact key, a page size of 1 to 200 (the server's default is 50) and the cursor of the previous page. */
export interface RemoteRunFeedbackListOptions {
  readonly key?: string;
  readonly limit?: number;
  readonly cursor?: string;
  readonly signal?: AbortSignal;
}

/** `client.runs.feedback`: judgements on a run, as `omega runs feedback` writes them. */
export interface RemoteRunFeedbackResource {
  /** Stores one item and returns it. Reusing an `idempotencyKey` replays the first answer. */
  create(runId: string, request: RemoteRunFeedbackRequest, options?: RemoteRunFeedbackWriteOptions): Promise<RemoteRunFeedback>;
  /** Reads one page, newest first; pass `nextCursor` back as `cursor` for the next. */
  list(runId: string, options?: RemoteRunFeedbackListOptions): Promise<RemoteRunFeedbackList>;
  /** Deletes one item the caller wrote. */
  delete(runId: string, feedbackId: string, options?: RemoteRunFeedbackWriteOptions): Promise<RemoteRunFeedbackDeleted>;
}

/** What the resource needs from the client: its requests, its own-field reader and its error constructor. */
export interface RunFeedbackDeps {
  get<T>(path: string, signal?: AbortSignal): Promise<T>;
  send<T>(method: string, path: string, body: unknown, headers: Record<string, string>, signal?: AbortSignal): Promise<T>;
  ownField(holder: unknown, key: string): unknown;
  isRecord(value: unknown): value is Record<string, unknown>;
  isAbortSignal(value: unknown): value is AbortSignal;
}

const KEY = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
const MAX_TEXT = 10_000, MAX_CORRECTION_BYTES = 64 * 1024, MAX_LIMIT = 200;
const FIELDS = ["key", "score", "value", "comment", "correction"];

function invalid(message: string): RemoteAgentError {
  return new RemoteAgentError(null, "invalid_request", message);
}

/** The feedback resource of a client. */
export function createRunFeedback(deps: RunFeedbackDeps): RemoteRunFeedbackResource {
  const { get, send, ownField, isRecord, isAbortSignal } = deps;
  const segment = (value: unknown, name: string): string => {
    if (typeof value !== "string" || value === "") throw invalid(`${name} is a non-empty string.`);
    if (value === "." || value === "..") throw invalid(`${name} cannot be a dot segment.`);
    try { return encodeURIComponent(value); } catch { throw invalid(`${name} must be well-formed Unicode.`); }
  };
  const path = (runId: unknown) => `/studio/v1/runs/${segment(runId, "runId")}/feedback`;
  const key = (value: unknown): string => {
    if (typeof value !== "string" || !KEY.test(value)) {
      throw invalid("key must be 1 to 128 letters, digits or . _ : -, starting with a letter or digit.");
    }
    return value;
  };
  const optionsOf = (options: unknown, allowed: readonly string[], where: string): { signal: AbortSignal | undefined; given: (name: string) => unknown } => {
    if (options === undefined) return { signal: undefined, given: () => undefined };
    if (!isRecord(options)) throw invalid(`${where} takes an options object.`);
    const unknown = Object.keys(options).find((name) => !allowed.includes(name));
    if (unknown !== undefined) throw invalid(`${where} does not take the option ${unknown}; it takes ${allowed.join(", ")}.`);
    const signal = ownField(options, "signal");
    if (signal !== undefined && !isAbortSignal(signal)) throw invalid("signal must be an AbortSignal.");
    return { signal, given: (name) => ownField(options, name) };
  };
  const headers = (given: unknown): Record<string, string> => {
    if (given === undefined) return {};
    if (typeof given !== "string" || given.trim() === "") throw invalid("idempotencyKey must be a nonblank string.");
    return { "idempotency-key": given };
  };
  const body = (request: unknown): Record<string, unknown> => {
    if (!isRecord(request)) throw invalid("A feedback request is an object with a key and a score, value, comment or correction.");
    const unknown = Object.keys(request).find((name) => !FIELDS.includes(name));
    if (unknown !== undefined) throw invalid(`${unknown} is not a feedback field; the fields are ${FIELDS.join(", ")}.`);
    const out: Record<string, unknown> = { key: key(ownField(request, "key")) };
    const score = ownField(request, "score"), value = ownField(request, "value"), comment = ownField(request, "comment"), correction = ownField(request, "correction");
    if (score !== undefined && score !== null) {
      if (typeof score !== "boolean" && !(typeof score === "number" && Number.isFinite(score))) throw invalid("score must be a finite number or a boolean.");
      out.score = score;
    }
    if (value !== undefined) {
      if (typeof value === "string" ? value.length > MAX_TEXT : typeof value !== "boolean" && !(typeof value === "number" && Number.isFinite(value))) {
        throw invalid(`value must be a string of at most ${MAX_TEXT} characters, a finite number or a boolean.`);
      }
      out.value = value;
    }
    if (comment !== undefined) {
      if (typeof comment !== "string" || comment.length < 1 || comment.length > MAX_TEXT) throw invalid(`comment must be 1 to ${MAX_TEXT} characters.`);
      out.comment = comment;
    }
    if (correction !== undefined) {
      let size = Number.POSITIVE_INFINITY;
      try { size = new TextEncoder().encode(JSON.stringify(correction) ?? "").length; } catch { /* not JSON */ }
      if (correction === null || size > MAX_CORRECTION_BYTES) throw invalid("correction must be JSON that is not null and serialises to at most 64 KiB.");
      out.correction = correction;
    }
    if (Object.keys(out).length === 1) throw invalid("A feedback request needs at least one of score, value, comment or correction.");
    return out;
  };

  return {
    create: async (runId, request, options) => {
      const target = path(runId), sent = body(request);
      const { signal, given } = optionsOf(options, ["idempotencyKey", "signal"], "runs.feedback.create");
      const answer = await send<{ readonly feedback?: RemoteRunFeedback }>("POST", target, sent, headers(given("idempotencyKey")), signal);
      return ownField(answer, "feedback") as RemoteRunFeedback;
    },
    list: async (runId, options) => {
      const target = path(runId);
      const { signal, given } = optionsOf(options, ["key", "limit", "cursor", "signal"], "runs.feedback.list");
      const query: string[] = [];
      if (given("key") !== undefined) query.push(`key=${encodeURIComponent(key(given("key")))}`);
      const limit = given("limit");
      if (limit !== undefined) {
        if (typeof limit !== "number" || !Number.isInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid(`limit must be a whole number from 1 to ${MAX_LIMIT}.`);
        query.push(`limit=${limit}`);
      }
      const cursor = given("cursor");
      if (cursor !== undefined) {
        if (typeof cursor !== "string" || cursor === "") throw invalid("cursor is the nextCursor string of the previous page.");
        query.push(`cursor=${encodeURIComponent(cursor)}`);
      }
      return get<RemoteRunFeedbackList>(`${target}${query.length === 0 ? "" : `?${query.join("&")}`}`, signal);
    },
    delete: async (runId, feedbackId, options) => {
      const target = `${path(runId)}/${segment(feedbackId, "feedbackId")}`;
      const { signal, given } = optionsOf(options, ["idempotencyKey", "signal"], "runs.feedback.delete");
      return send<RemoteRunFeedbackDeleted>("DELETE", target, undefined, headers(given("idempotencyKey")), signal);
    }
  };
}
