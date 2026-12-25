/**
 * The key a model provider sent stays out of the error it raises when the server's answer repeats it.
 *
 * Every model provider sends through `keepModelFetchOnHost` (model-no-send.ts), which {@link notingSentHeaders} wraps:
 * it notes the headers of each answer, also when a transport put the key there itself or renewed it. The code that
 * makes an error out of an answer asks {@link maskSentHeaders} for the text to show, and reads JSON through
 * {@link readModelJson} and {@link parseModelJson}, whose error quotes nothing.
 */
import { failureWords } from "./model-error-words.js";
import { maskKnownSecretSpellings, secretValueSpellings } from "./provider-secret-mask.js";
import { sentCredentialValues } from "./sent-credential-parts.js";

/** Headers that say what a request is, and hold nothing of the person who sent it. */
const FRAMING = new Set([
  "accept",
  "anthropic-beta",
  "anthropic-version",
  "content-type",
  "x-amz-content-sha256",
  "x-amz-date",
]);

/** What of the headers of a request has to be hidden: each value, and the credential in an authorization. */
export function sentHeaderValues(headers: Iterable<readonly [string, string]>): string[] {
  const values: string[] = [];
  for (const [header, value] of headers) {
    // Values that were set are known, not guessed from their shape.
    const name = header.toLowerCase();
    if (FRAMING.has(name)) continue;
    values.push(...sentCredentialValues(name, value)); // a server may repeat one part alone
    if (name === "authorization" || name === "proxy-authorization") {
      const credential = /^(?:Bearer|Basic)\s+(.+)$/i.exec(value)?.[1];
      if (credential !== undefined) values.push(credential);
    }
  }
  return values;
}

/** The headers each answer was asked with. */
const askedWith = new WeakMap<object, readonly (readonly [string, string])[]>();

/** The headers of a request as they are given: `Headers` refuses some values that a `fetch` of someone else's may send. */
function headerEntries(headers: unknown): (readonly [string, string])[] {
  const entries: (readonly [string, string])[] = [];
  try {
    if (typeof headers !== "object" || headers === null) return entries;
    const listed = (headers as { [Symbol.iterator]?: unknown })[Symbol.iterator] !== undefined;
    for (const [name, value] of listed
      ? (headers as Iterable<readonly [unknown, unknown]>)
      : Object.entries(headers)) {
      const text = String(value);
      entries.push([String(name), text]);
      // Sent without the spaces around it.
      if (text.trim() !== text) entries.push([String(name), text.trim()]);
    }
  } catch {
    // What cannot be read is not known, and an answer that came is never lost for it.
  }
  return entries;
}

/** `send`, which notes for each answer what it was asked with. It adds nothing to the request, and never fails itself. */
export function notingSentHeaders(send: typeof fetch): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit): Promise<Response> => {
    const answer = await send(input, init);
    // A stand-in for fetch may answer with less than a Response.
    if (typeof answer !== "object" || answer === null) return answer;
    const request = typeof Request === "function" && input instanceof Request ? input : undefined;
    // A fetch inside this one may have noted a key of its own.
    const inside = askedWith.get(answer) ?? [];
    askedWith.set(answer, [...inside, ...headerEntries(init?.headers ?? request?.headers)]);
    return answer;
  }) as typeof fetch;
}

/** Hands what is known of `from` on to `to`, the answer that takes its place, and gives `to` back. */
export function carrySentHeaders<T>(from: unknown, to: T): T {
  if (typeof from !== "object" || from === null || typeof to !== "object" || to === null) return to;
  const headers = askedWith.get(from);
  if (headers !== undefined) askedWith.set(to, headers);
  return to;
}

/** `text` of `answer` with what was sent for it replaced by `[redacted]`. Throws when the text cannot be masked safely. */
export function maskSentHeaders(answer: object, text: string): string {
  const headers = askedWith.get(answer);
  if (headers === undefined || text === "") return text;
  return maskKnownSecretSpellings(text, secretValueSpellings(sentHeaderValues(headers)));
}

/** {@link maskSentHeaders} for a message, which says that its text is withheld when it cannot be masked safely. */
export function sentHeadersMasked(answer: object, text: string): string {
  try {
    return maskSentHeaders(answer, text);
  } catch {
    return "[diagnostic withheld]";
  }
}

/** The JSON of a model's answer. */
export function parseModelJson(text: string): unknown {
  try {
    return JSON.parse(text) as unknown;
  } catch (error) {
    throw modelJsonError(error);
  }
}

/** The JSON of a whole answer. An answer that breaks off keeps the error of its connection. */
export async function readModelJson(answer: Response): Promise<unknown> {
  try {
    return (await answer.json()) as unknown;
  } catch (error) {
    throw modelJsonError(error);
  }
}

/**
 * `error`, or for a JSON syntax error one that says where it is: the parser's own words quote the text around it. Of
 * that text it names only the words that tell failures apart: a server that answers `overloaded` is asked again.
 */
function modelJsonError(error: unknown): unknown {
  if (!(error instanceof SyntaxError)) return error;
  const position = /\bposition \d+(?: \(line \d+ column \d+\))?/.exec(error.message)?.[0] ?? "";
  const where =
    position !== ""
      ? ` (at ${position})`
      : error.message === "Unexpected end of JSON input"
        ? ": it ends too early"
        : "";
  const words = failureWords(error.message.replace(position, ""));
  const named = words.length === 0 ? "" : ` It says: ${words.join(", ")}.`;
  return new SyntaxError(`The model provider's answer is not valid JSON${where}.${named}`);
}
