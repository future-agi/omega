// How a capability client's POST fails, and what a capability relay answers when its upstream fails a publish: one
// concern, shared by the plane (`remote-capability-plane.ts`) and the registry (`remote-capability-registry.ts`). A
// relay is a plane or registry server whose plane or store is the stock client of another server, its upstream. The
// package index exports only `RemoteCapabilityError` and its types from here.

/**
 * An error code as an answer may carry one: one plain word of letters, digits and `_`, starting with a letter, at
 * most 64 characters, such as `forbidden`, `upstream_refused` or `ECONNREFUSED`. What crosses a relay as its
 * `upstreamError` is narrower: a code on the fixed list `UPSTREAM_ERRORS`, and `upstream_error` for any other.
 */
const CODE = /^[A-Za-z][A-Za-z0-9_]{0,63}$/;

/** How long a client reads the body of an answer outside 2xx for its error code before it gives up and cancels it. */
const ERROR_BODY_MS = 2_000;
/** How much of such a body it reads from a body stream: a longer body names no code, and is cancelled there. */
const ERROR_BODY_BYTES = 64 * 1024;

/**
 * How a capability client's call failed: `refused`, the server answered outside 2xx; `unreachable`, it gave no
 * answer (the transport threw); `invalid_answer`, it answered 2xx with a body that is not a publish answer: not JSON,
 * or, to a relay, JSON without what a publish answers (a plane's own `ok: true`, a registry's own non-empty string
 * `id`).
 */
export type RemoteCapabilityFailureReason = "refused" | "unreachable" | "invalid_answer";

/** The `error` a relay answers 502 with, by why its upstream failed the publish. */
const RELAY_ERRORS: Readonly<Record<RemoteCapabilityFailureReason, string>> = Object.freeze({
  refused: "upstream_refused",
  unreachable: "upstream_unreachable",
  invalid_answer: "upstream_invalid_answer"
});
const RELAY_ERROR_CODES: ReadonlySet<string> = new Set(Object.values(RELAY_ERRORS));

/** What a {@link RemoteCapabilityError} is made from. */
export interface RemoteCapabilityErrorInit {
  /** The route called, such as `/capability-plane/publish`. */
  readonly route: string;
  /** The full URL called. */
  readonly url: string;
  readonly reason: RemoteCapabilityFailureReason;
  /** The server's HTTP status, when it answered. */
  readonly status?: number | undefined;
  /** The server's error code, or the transport's for `unreachable`. One word; anything else is left out. */
  readonly code?: string | undefined;
  /** For a relay's 502: its upstream's HTTP status, when the upstream answered. */
  readonly upstreamStatus?: number | undefined;
  /** For a relay's 502: its upstream's error code. Any value off the fixed list of `upstreamError` is `upstream_error`. */
  readonly upstreamError?: string | undefined;
  /** What the transport, or the JSON parse, threw. */
  readonly cause?: unknown;
}

/** `value` when it is an HTTP status (an integer from 100 to 599). */
function httpStatus(value: unknown): number | undefined {
  return typeof value === "number" && Number.isInteger(value) && value >= 100 && value <= 599 ? value : undefined;
}

/** `value` when it is one word, as an error code is. */
function word(value: unknown): string | undefined {
  return typeof value === "string" && CODE.test(value) ? value : undefined;
}

/**
 * The fixed list of codes a relay passes on as `upstreamError`: these sixteen, any `UND_ERR_` code in upper snake case
 * (`UPSTREAM_ERROR_FAMILIES`, such as undici's `UND_ERR_SOCKET`) and any `upstream_` code in lower snake case (such as
 * a relay's own `upstream_refused`), each at most 64 characters. Matched case-sensitively.
 */
const UPSTREAM_ERRORS: ReadonlySet<string> = new Set([
  "forbidden",
  "unauthorized",
  "not_found",
  "rate_limited",
  "invalid",
  "conflict",
  "unavailable",
  "ENOENT",
  "EACCES",
  "ECONNREFUSED", "ETIMEDOUT",
  "ENOTFOUND", "ECONNRESET", "EPIPE", "EHOSTUNREACH", "ECONNABORTED"
]);
/**
 * `UND_ERR_` then upper snake case, or `upstream_` then lower snake case: parts of capital (or small) letters and
 * digits joined by single `_`, the first part starting with a letter.
 */
const UPSTREAM_ERROR_FAMILIES = /^(?:UND_ERR_[A-Z][A-Z0-9]*(?:_[A-Z0-9]+)*|upstream_[a-z][a-z0-9]*(?:_[a-z0-9]+)*)$/;
/** The `upstreamError` a relay passes on for any token the fixed list does not hold. */
const UPSTREAM_ERROR_OTHER = "upstream_error";

/**
 * The `upstreamError` for an upstream's first token (its answer's `error` up to the first `:`, or its transport's code):
 * the token when the fixed list holds it, else `upstream_error`, for an empty, missing or non-string token too.
 */
function upstreamErrorCode(token: unknown): string {
  if (typeof token !== "string" || !CODE.test(token)) return UPSTREAM_ERROR_OTHER;
  return UPSTREAM_ERRORS.has(token) || UPSTREAM_ERROR_FAMILIES.test(token) ? token : UPSTREAM_ERROR_OTHER;
}

/**
 * A publish to a capability server that did not complete. `OmegaRemoteCapabilityPlane.publish` and
 * `OmegaRemoteCapabilityRegistry.publish` reject with it when their server is a relay that answered `502`: the relay's
 * upstream refused the publish, could not be reached, or answered with a body that is not a publish answer. Every
 * other failure still falls back, as each client's docs say. `createCapabilityPlaneHttpHandler` and
 * `createCapabilityRegistryHttpHandler` answer `502` when their plane's or store's publish rejects with it.
 */
export class RemoteCapabilityError extends Error {
  /** The route called, such as `/capability-plane/publish`. */
  readonly route: string;
  /** The full URL called. */
  readonly url: string;
  /** How the call failed. A relay's 502 is `refused`, with `status` 502 and `code` `upstream_<reason>`. */
  readonly reason: RemoteCapabilityFailureReason;
  /** The server's HTTP status, as its answer gave it, when it answered. */
  readonly status: number | undefined;
  /**
   * The server's error code: its answer's `error` when that is one word, or the word before its first `:` (`forbidden`,
   * `unauthorized`, `upstream_refused`). For `unreachable`, the transport's code, such as `ECONNREFUSED`, when it gives
   * one.
   */
  readonly code: string | undefined;
  /** For a relay's 502: its upstream's HTTP status, when the upstream answered. */
  readonly upstreamStatus: number | undefined;
  /**
   * For a relay's 502: its upstream's error code, from a fixed list: `forbidden`, `unauthorized`, `not_found`,
   * `rate_limited`, `invalid`, `conflict`, `unavailable`, `ENOENT`, `EACCES`, `ECONNREFUSED`, `ETIMEDOUT`, `ENOTFOUND`,
   * `ECONNRESET`, `EPIPE`, `EHOSTUNREACH`, `ECONNABORTED`, any `UND_ERR_<UPPER_SNAKE>` or `upstream_<lower_snake>` code
   * of at most 64 characters, matched case-sensitively; others are `upstream_error`. Undefined when the 502 names none.
   */
  readonly upstreamError: string | undefined;

  constructor(init: RemoteCapabilityErrorInit) {
    if (!Object.hasOwn(RELAY_ERRORS, init.reason)) {
      throw new TypeError(`RemoteCapabilityError: reason must be refused, unreachable or invalid_answer, not ${String(init.reason)}`);
    }
    const status = typeof init.status === "number" ? init.status : undefined;
    const code = word(init.code);
    const upstreamStatus = httpStatus(init.upstreamStatus);
    const upstreamError = init.upstreamError === undefined ? undefined : upstreamErrorCode(init.upstreamError);
    super(describeFailure(init.url, init.reason, status, code, upstreamStatus, upstreamError), init.cause === undefined ? undefined : { cause: init.cause });
    this.name = "RemoteCapabilityError";
    this.route = init.route;
    this.url = init.url;
    this.reason = init.reason;
    this.status = status;
    this.code = code;
    this.upstreamStatus = upstreamStatus;
    this.upstreamError = upstreamError;
  }
}

function describeFailure(
  url: string,
  reason: RemoteCapabilityFailureReason,
  status: number | undefined,
  code: string | undefined,
  upstreamStatus: number | undefined,
  upstreamError: string | undefined
): string {
  const named = (text: string, name: string | undefined) => (name === undefined ? text : `${text} (${name})`);
  if (reason === "unreachable") return named(`${url} could not be reached`, code);
  const notAnswer = (answered: number | string) => `answered ${answered} with a body that is not a publish answer`;
  if (reason === "invalid_answer") return `${url} ${notAnswer(status ?? "2xx")}`;
  const answered = named(`${url} answered ${status ?? "outside 2xx"}`, code);
  if (code === undefined || !RELAY_ERROR_CODES.has(code)) return answered;
  const upstream = code === RELAY_ERRORS.unreachable
    ? "its upstream could not be reached"
    : upstreamStatus === undefined
      ? "its upstream failed"
      : `its upstream ${code === RELAY_ERRORS.invalid_answer ? notAnswer(upstreamStatus) : `answered ${upstreamStatus}`}`;
  return `${answered}: ${named(upstream, upstreamError)}`;
}

/**
 * The error code an answer's body names: its own `error` when that is one word, or the word before its first `:`, as in
 * `forbidden: capability.id ...`. A message with no such word (`unknown capability route /x`) names none, so no message
 * text is passed on.
 */
function answerErrorCode(body: unknown): string | undefined {
  if (typeof body !== "object" || body === null || !Object.hasOwn(body, "error")) return undefined;
  const error = (body as { error?: unknown }).error;
  if (typeof error !== "string") return undefined;
  const colon = error.indexOf(":");
  return word(colon === -1 ? error : error.slice(0, colon));
}

/** The code a transport error gives (Node's `ECONNREFUSED`, `ENOTFOUND`, undici's on `cause`), read as own properties. */
function transportErrorCode(error: unknown): string | undefined {
  try {
    let current: unknown = error;
    for (let depth = 0; depth < 2 && typeof current === "object" && current !== null; depth += 1) {
      const code = Object.hasOwn(current, "code") ? word((current as { code?: unknown }).code) : undefined;
      if (code !== undefined) return code;
      current = Object.hasOwn(current, "cause") ? (current as { cause?: unknown }).cause : undefined;
    }
  } catch {
    // an accessor that throws, or a revoked Proxy: no code
  }
  return undefined;
}

/** The parts of a `fetch` response a capability client reads. `body`, a `fetch` Response's stream, is read when present. */
interface CapabilityResponse {
  readonly ok: boolean;
  readonly status: number;
  readonly body?: unknown;
  json(): Promise<unknown>;
}

/** What one POST of a capability client came to: the parsed answer and the 2xx status it came with, or how it failed. */
export type CapabilityPostOutcome = { readonly answer: unknown; readonly status: number } | { readonly failed: RemoteCapabilityError };

/** The reader of a body stream, as a `fetch` Response's `body.getReader()` gives one. */
interface BodyReader {
  read(): Promise<{ readonly done: boolean; readonly value?: unknown }>;
  cancel(): Promise<void>;
}

/** A reader of `res.body` when it is a stream (a `fetch` Response's), else undefined: no stream, or one already taken. */
function bodyReader(res: CapabilityResponse): BodyReader | undefined {
  try {
    const body = res.body;
    if (typeof body !== "object" || body === null || typeof (body as { getReader?: unknown }).getReader !== "function") return undefined;
    return (body as { getReader(): BodyReader }).getReader();
  } catch {
    return undefined; // a locked or disturbed stream: no reader
  }
}

/** The JSON of a body stream of at most `ERROR_BODY_BYTES`; undefined when it is longer, or not bytes. */
async function readCapped(reader: BodyReader): Promise<unknown> {
  const chunks: Uint8Array[] = [];
  let size = 0;
  for (;;) {
    const { done, value } = await reader.read();
    if (done) break;
    if (!(value instanceof Uint8Array)) return undefined;
    size += value.byteLength;
    if (size > ERROR_BODY_BYTES) return undefined; // over the cap: no code
    chunks.push(value);
  }
  const bytes = new Uint8Array(size);
  let at = 0;
  for (const chunk of chunks) {
    bytes.set(chunk, at);
    at += chunk.byteLength;
  }
  return JSON.parse(new TextDecoder().decode(bytes));
}

/**
 * The parsed body of an answer outside 2xx, read for its error code: for at most `ERROR_BODY_MS`, and at most
 * `ERROR_BODY_BYTES` of a body stream, after which a body still open is cancelled, so a stalled, endless or huge error
 * body never holds the call. An answer with no stream (an in-process adapter, a fetch of your own) is read with its
 * `json()`, within the same time. Undefined when the body is not JSON, runs over either bound, or cannot be read.
 */
async function readErrorBody(res: CapabilityResponse): Promise<unknown> {
  let timer: ReturnType<typeof setTimeout> | undefined;
  const deadline = new Promise<undefined>((resolve) => {
    timer = setTimeout(resolve, ERROR_BODY_MS, undefined);
  });
  const reader = bodyReader(res);
  try {
    const read = reader === undefined ? Promise.resolve().then(() => res.json()) : readCapped(reader);
    return await Promise.race([read.catch(() => undefined), deadline]);
  } finally {
    clearTimeout(timer);
    if (reader !== undefined) {
      try {
        void reader.cancel().catch(() => undefined); // releases a body still open; a read one is already closed
      } catch {
        // a reader whose cancel throws: nothing more to release
      }
    }
  }
}

/**
 * POST `payload` as JSON to `url` and read the answer. A failure is returned, never thrown: the server answered outside
 * 2xx (its body is read for its error code, and for a relay's 502 its upstream's, within the bounds of `readErrorBody`),
 * the transport threw, or a 2xx body is not JSON. The error's `cause` is what was thrown. Whether a 2xx answer is a
 * publish answer is for the relay to check (`notAPublishAnswer`); the clients' own calls take it as it is.
 */
export async function postCapability(
  send: (url: string, init: { method: string; headers: Record<string, string>; body: string }) => Promise<CapabilityResponse>,
  route: string,
  url: string,
  headers: Record<string, string>,
  payload: unknown
): Promise<CapabilityPostOutcome> {
  let res: CapabilityResponse;
  try {
    res = await send(url, { method: "POST", headers, body: JSON.stringify(payload ?? {}) });
  } catch (error) {
    return { failed: new RemoteCapabilityError({ route, url, reason: "unreachable", code: transportErrorCode(error), cause: error }) };
  }
  if (!res.ok) {
    const body = await readErrorBody(res);
    const code = answerErrorCode(body);
    const relay = res.status === 502 && code !== undefined && RELAY_ERROR_CODES.has(code);
    return {
      failed: new RemoteCapabilityError({
        route,
        url,
        reason: "refused",
        status: res.status,
        code,
        ...(relay ? relayDetail(body as object) : {})
      })
    };
  }
  try {
    return { answer: await res.json(), status: res.status };
  } catch (error) {
    return { failed: new RemoteCapabilityError({ route, url, reason: "invalid_answer", status: res.status, cause: error }) };
  }
}

/** A relay's 502 body's `upstreamStatus` and `upstreamError` (off the fixed list: `upstream_error`), read as own properties. */
function relayDetail(body: object): { upstreamStatus?: number; upstreamError?: string } {
  const own = (key: string): unknown => (Object.hasOwn(body, key) ? (body as Record<string, unknown>)[key] : undefined);
  const upstreamStatus = httpStatus(own("upstreamStatus"));
  const named = own("upstreamError");
  const upstreamError = named === undefined ? undefined : upstreamErrorCode(named);
  return { ...(upstreamStatus === undefined ? {} : { upstreamStatus }), ...(upstreamError === undefined ? {} : { upstreamError }) };
}

/**
 * The failure of a publish through a relay whose upstream answered 2xx with JSON that is not a publish answer: no own
 * `ok: true` from a plane server, no own non-empty string `id` from a registry server (an older relay's fallback record
 * with `id: ""` among them). The relay answers it 502 `upstream_invalid_answer`, as a body that is not JSON.
 */
export function notAPublishAnswer(route: string, url: string, status: number): RemoteCapabilityError {
  return new RemoteCapabilityError({ route, url, reason: "invalid_answer", status });
}

/** True when `error` is a relay's 502: the server's upstream failed the publish, which the clients reject on. */
export function isRelayFailure(error: RemoteCapabilityError): boolean {
  return error.reason === "refused" && error.status === 502 && error.code !== undefined && RELAY_ERROR_CODES.has(error.code);
}

/**
 * What a relay answers when its plane's or store's publish rejected with `error`: `502` with `error` naming why
 * (`upstream_refused`, `upstream_unreachable`, `upstream_invalid_answer`) and the upstream's HTTP status as
 * `upstreamStatus` when it answered. `upstream_refused` and `upstream_unreachable` always carry `upstreamError`: the
 * upstream's first token (`error.code`) when the fixed list holds it (`UPSTREAM_ERRORS`, `UPSTREAM_ERROR_FAMILIES`),
 * else `upstream_error`. `upstream_invalid_answer` carries none.
 */
export function relayFailureAnswer(error: RemoteCapabilityError): { readonly status: 502; readonly body: Record<string, unknown> } {
  const reason: RemoteCapabilityFailureReason = Object.hasOwn(RELAY_ERRORS, error.reason) ? error.reason : "refused";
  const body: Record<string, unknown> = { error: RELAY_ERRORS[reason] };
  const upstreamStatus = httpStatus(error.status);
  if (upstreamStatus !== undefined) body["upstreamStatus"] = upstreamStatus;
  if (reason !== "invalid_answer") body["upstreamError"] = upstreamErrorCode(error.code);
  return { status: 502, body };
}
