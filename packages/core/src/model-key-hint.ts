/**
 * The plain key sentence for a provider's 401 or 403. It lives apart from `model-spec-hints.ts`, which must stay a
 * leaf, because it needs `ModelProviderHttpError`.
 *
 * The sentence is set where each provider already builds its {@link ModelProviderHttpError} from the vendor's
 * Response, after the provider's own checks have read that Response and that error: nothing here reads a body, wraps
 * `fetch` or throws, so the one-key resend checks, Anthropic's 401 branch and every field the provider sets see the
 * same Response and error as without it. Only `message` (and the first line of `stack`) change; the vendor's own
 * words move to `cause`, masked with the provider's failure-diagnostic mask and capped at
 * {@link KEY_ERROR_CAUSE_LIMIT_BYTES}.
 */
import { globalModelFetch } from "./model-http-fetch.js";
import { ModelProviderHttpError } from "./model-provider-http-error.js";
import { BUILTIN_PROVIDERS } from "./model-registry/builtin-providers.js";
import { missingKeyMessage, refusedKeyMessage } from "./model-spec-hints.js";
import { ownField, regExpMatchAll, regExpReplace } from "./own-fields.js";
import { isTestFetch } from "./test-fetch-mark.js";

/** The most UTF-8 bytes of the vendor's reply a key error keeps on its `cause`. */
export const KEY_ERROR_CAUSE_LIMIT_BYTES = 2048;

/** The most characters of the vendor's reason a refused-key sentence shows. */
export const KEY_ERROR_REASON_LIMIT = 120;

interface KeyHint {
  readonly vendor: string;
  readonly keyEnv: readonly string[];
  readonly keySent: boolean;
}

const hints = new WeakMap<object, KeyHint>();

/**
 * Set by the worker of `omega dev` and `omega serve` alone (`packages/studio/src/worker/worker-env.ts`), before a
 * project loads. For the variables a route reads its key from, it answers the key Studio left there (`now`) and those
 * that a key given or forgotten in Studio's page took the place of (`replaced`; `""`: there was none), and undefined
 * when the page changed none of them. A value that the project's own code wrote is in neither. A symbol of the process,
 * so it reaches the project's own copy of this package.
 */
const STUDIO_KEYS = Symbol.for("omega.studio.sessionModelKeys");

type KeyEnvironment = Readonly<Record<string, string | undefined>>;
type StudioKeys = (keyEnv: readonly string[]) => { readonly now: string; readonly replaced: ReadonlySet<string> } | undefined;

function studioKeys(): StudioKeys | undefined {
  return (globalThis as unknown as Record<symbol, StudioKeys | undefined>)[STUDIO_KEYS];
}

/** True for a route that read its key from the process environment itself, in a process whose keys Studio's page can change. */
function followsStudioKeys(options: { readonly apiKey?: string | undefined }, env: KeyEnvironment): boolean {
  return ownField(options, "apiKey") === undefined && env === process.env && studioKeys() !== undefined;
}

/**
 * The key a route sends with this call. It is `built`, the one the route was made with, except when a key given or
 * forgotten in Studio's page took the place of that very key: then it is the one Studio left there. The variable itself
 * is not read again, for the project's code may have put another customer's key into it: a key that code chose, or was
 * given in its options, never changes and never reaches another route. With no key left in place of the one the route
 * was made with, it throws the plain "No API key for ..." and nothing is sent; a route made without one answers `""`.
 */
export function keyForCall(
  built: string, options: { readonly apiKey?: string | undefined }, env: KeyEnvironment, keyEnv: readonly string[], providerId: string
): string {
  const studio = followsStudioKeys(options, env) ? studioKeys()?.(keyEnv) : undefined;
  if (studio === undefined || !studio.replaced.has(built.trim())) return built;
  if (studio.now === "" && built !== "") throw noKeyError(providerId, keyEnv);
  return studio.now;
}

/** The bearer key options of a route: its `apiKey`, or under Studio a `token` read at each call ({@link keyForCall}). */
export function bearerKey(
  apiKey: string | undefined, options: { readonly apiKey?: string | undefined }, env: KeyEnvironment, keyEnv: readonly string[], providerId: string
): { readonly apiKey?: string; readonly token?: () => string } {
  if (followsStudioKeys(options, env)) return { token: () => keyForCall(apiKey ?? "", options, env, keyEnv, providerId) };
  return apiKey !== undefined ? { apiKey } : {};
}

/** Status 401 and `dispatched` false: nothing was sent, so no retry sends it again. */
function noKeyError(providerId: string, keyEnv: readonly string[]): ModelProviderHttpError {
  return new ModelProviderHttpError(missingKeyMessage(vendorOf(providerId), keyEnv), 401, undefined, undefined, undefined, undefined, { dispatched: false });
}

/**
 * Marks `provider` (built by `createProviderFromModel` for the route `providerId`) so its 401 and 403 errors read as
 * the plain key sentence: "No API key for ..." when the route was built with no key (`keySent` false), "The model
 * provider refused the key (...)" when it sent one. Returns `provider` itself.
 */
export function registerKeyHint<P extends object>(provider: P, providerId: string, keyEnv: readonly string[], keySent: boolean): P {
  hints.set(provider, Object.freeze({ vendor: vendorOf(providerId), keyEnv: Object.freeze([...keyEnv]), keySent }));
  return provider;
}

/**
 * The `fetch` option for a route whose vendor needs a key: with `keyMissing`, a `fetch` that sends nothing and rejects
 * with the plain "No API key for ..." {@link ModelProviderHttpError} (status 401, dispatched `false`, so no retry sends
 * it again), unless the `fetch` it would call is a test stand-in marked with `markTestFetch` (a recorded replay from `@omega/core/testing` is one), which answers the call
 * itself and reaches no vendor. With a key, the caller's own `fetch`, or nothing so the provider picks its default.
 * `laterKey` answers the key that Studio's page has put in place since ({@link keyForCall}): with one, the call is sent.
 */
export function keyRouteFetch(
  fetchImpl: typeof fetch | undefined,
  keyMissing: boolean,
  providerId: string,
  keyEnv: readonly string[],
  laterKey?: () => string
): { readonly fetch?: typeof fetch } {
  if (!keyMissing) return fetchImpl !== undefined ? { fetch: fetchImpl } : {};
  // A recorded replay in place answers the call itself and reaches no vendor: the provider keeps the fetch it has, so it treats the call as it does under a replay.
  if (isTestFetch(fetchImpl ?? globalModelFetch())) return fetchImpl !== undefined ? { fetch: fetchImpl } : {};
  const refuse: typeof fetch = async (input, init) => {
    const current = fetchImpl ?? globalModelFetch();
    if (isTestFetch(current) || (laterKey !== undefined && laterKey() !== "")) return current(input, init);
    throw noKeyError(providerId, keyEnv);
  };
  return { fetch: refuse };
}

/** The vendor id of a model spec's prefix: `claude:` is Anthropic's. */
function vendorOf(providerId: string): string {
  const spec = providerId.split(":")[0]?.toLowerCase() ?? providerId;
  return spec === "claude" ? "anthropic" : spec;
}

/** The vendor's name as the provider catalog labels it, without the label's note in brackets: "Anthropic", "OpenAI". */
function vendorName(vendor: string): string {
  const entry = BUILTIN_PROVIDERS.find((provider) => provider.id === vendor || (provider.aliases ?? []).includes(vendor));
  const label = entry?.label.replace(/\s*\([^)]*\)\s*$/, "").trim();
  return label !== undefined && label !== "" ? label : vendor;
}

/**
 * `error`, the provider's own error for a non-2xx Response, with the plain key sentence as its message when
 * `provider` was registered with {@link registerKeyHint} and the status is 401 or 403. The previous message (the
 * vendor's reply) becomes the error's `cause`: each of `secrets` (values the provider resolved into the request body
 * only, such as MCP tokens) of at least 4 characters replaced by `[redacted]`, longest first, then masked with `mask`,
 * then key shapes redacted, then capped. If masking fails, the cause says the
 * reply was withheld. Any other error is returned untouched. The same object is returned: its class, status,
 * headers-derived fields and one-key evidence stay as they were.
 */
export function withKeyErrorMessage<E extends ModelProviderHttpError>(
  provider: object,
  error: E,
  mask: (text: string) => string,
  secrets: readonly string[] = []
): E {
  const hint = hints.get(provider);
  const status = ownField(error, "status");
  if (hint === undefined || (status !== 401 && status !== 403)) return error;
  const previous = error.message;
  let vendorReply: string;
  let reason: string | undefined;
  try {
    // The literal secrets first, longest first, so neither the mask nor a shorter secret leaves a piece of one behind.
    const literal = [...secrets].filter((secret) => secret.length >= 4).sort((a, b) => b.length - a.length);
    const masked = mask(literal.reduce((text, secret) => text.split(secret).join("[redacted]"), previous));
    vendorReply = capUtf8(redactKeyShapes(masked), KEY_ERROR_CAUSE_LIMIT_BYTES);
    reason = vendorReason(masked);
  } catch {
    vendorReply = `Model provider reply withheld: it could not be masked (status ${status}).`;
  }
  const keySent = hint.keySent || (studioKeys()?.(hint.keyEnv)?.now ?? "") !== "";
  const message = keySent ? refusedKeyMessage(vendorName(hint.vendor), status, reason, hint.keyEnv) : missingKeyMessage(hint.vendor, hint.keyEnv);
  error.message = message;
  const stack = ownField(error, "stack");
  if (typeof stack === "string") error.stack = restacked(stack, previous, message);
  const cause = new Error(vendorReply);
  // The cause is the vendor's words only: its own frames would repeat the error's.
  Object.defineProperty(cause, "stack", { value: `Error: ${vendorReply}`, enumerable: false, configurable: true, writable: true });
  Object.defineProperty(error, "cause", { value: cause, enumerable: false, configurable: true, writable: true });
  return error;
}

/** `stack` with `message` in place of `previous` in its header line, its frames as they were. */
function restacked(stack: string, previous: string, message: string): string {
  const sep = stack.indexOf(": ");
  if (sep !== -1 && stack.startsWith(previous, sep + 2)) {
    const frames = stack.slice(sep + 2 + previous.length);
    if (frames === "" || frames.startsWith("\n")) return `${stack.slice(0, sep)}: ${message}${frames}`;
  }
  const at = stack.indexOf("\n    at ");
  return `Error: ${message}${at === -1 ? "" : stack.slice(at)}`;
}

/** `text` cut to at most `limit` UTF-8 bytes, never inside a character. */
function capUtf8(text: string, limit: number): string {
  const encoder = new TextEncoder();
  if (encoder.encode(text).byteLength <= limit) return text;
  let end = Math.min(text.length, limit);
  while (end > 0 && encoder.encode(text.slice(0, end)).byteLength > limit) end -= 1;
  // Do not leave half of a surrogate pair at the end.
  const last = text.charCodeAt(end - 1);
  if (last >= 0xd800 && last <= 0xdbff) end -= 1;
  return text.slice(0, end);
}

/**
 * The vendor's own reason in an already masked "Model provider <id> failed: <status> <body>" message: the body's
 * `error.message` (Anthropic, OpenAI and the compatible APIs), `message`, `error` or `detail` string. Anything shaped
 * like a key (a known key prefix, or a long unbroken token) is replaced by `[redacted]`, so a key fragment the vendor
 * echoes is not shown; the result is one line of at most {@link KEY_ERROR_REASON_LIMIT} characters, cut at a word and not
 * inside a link ({@link cutReason}). `undefined` when the body names no reason.
 */
function vendorReason(masked: string): string | undefined {
  const body = /^Model provider \S+ failed: \d{3} ([\s\S]*)$/.exec(masked)?.[1];
  if (body === undefined) return undefined;
  let parsed: unknown;
  try {
    parsed = JSON.parse(body);
  } catch {
    return undefined;
  }
  const error = ownField(parsed, "error");
  const candidates = [ownField(error, "message"), ownField(parsed, "message"), error, ownField(parsed, "detail")];
  const found = candidates.find((value): value is string => typeof value === "string" && value.trim() !== "");
  if (found === undefined) return undefined;
  const text = redactKeyShapes(found)
    .replace(/[A-Za-z0-9_\-.*]{24,}/g, "[redacted]")
    .replace(/\s+/g, " ")
    .trim()
    .replace(/[.\s]+$/, "");
  return text === "" ? undefined : cutReason(text, KEY_ERROR_REASON_LIMIT);
}

/**
 * `text` cut to at most `limit` characters, an ellipsis included: at the last space before the cut, and before a link
 * the cut would fall inside, so a link is shown whole or not at all. Text that fits is returned as it is; text with
 * nothing before the cut is `undefined`.
 */
function cutReason(text: string, limit: number): string | undefined {
  if (text.length <= limit) return text;
  let end = limit - 1;
  for (const link of regExpMatchAll(text, /https?:\/\/\S+/g)) {
    const start = link.index;
    if (start < end && end < start + link[0].length) end = start;
  }
  const space = text.lastIndexOf(" ", end);
  if (space > 0 && text[end] !== " ") end = space;
  const kept = text.slice(0, end).replace(/[\s,;:]+$/, "");
  return kept === "" ? undefined : `${kept}…`;
}

/**
 * `text` with anything shaped like an API key (a known key prefix such as `sk-`, `gsk_` or `AIza`) replaced by
 * `[redacted]`. The provider's value-based mask removes the key it sent; this removes a fragment the vendor echoes.
 */
function redactKeyShapes(text: string): string {
  return regExpReplace(
    regExpReplace(text, /(^|[^A-Za-z0-9])(?:sk|pk|rk|gsk|xai|pplx|key)[-_][^\s"',;)]*/gi, "$1[redacted]"),
    /AIza[^\s"',;)]*/g,
    "[redacted]"
  );
}
