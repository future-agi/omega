/**
 * Keeps the name and password of a model address out of the error a failed request raises.
 *
 * Node's fetch refuses an address that holds a name and password (`https://name:password@host/v1`) and quotes the
 * whole address in the message, and in the cause's `input` when the address does not parse. That message reaches the
 * terminal, `--json`, the trace and the saved session, so it is changed here, where the exact address is known: a
 * password can hold an `@` or a `/`, which a rule that reads free text stops at.
 */

import { carryOneKeyGatewayEvidence } from "./one-key-gateway-evidence.js";
import { askedHeadersMask } from "./sent-key-mask.js";

/** The most causes read below an error; a cycle also stops the walk. */
const MAX_CAUSES = 8;

type FetchInput = string | URL | Request;
type Mask = (text: string) => string;

/** `send()`, with the name and password of `input` replaced in the error it fails with. Any other error is passed on as it is. */
export async function withAddressMasked(
  input: FetchInput,
  send: () => Promise<Response>,
): Promise<Response> {
  try {
    return await send();
  } catch (error) {
    throw orAsItIs(error, () => {
      maskInPlace(error, input);
      return error;
    });
  }
}

/**
 * `send()`, for a fetch that may be the caller's own: an error that quotes the name and password of `input`, or a
 * header value of `init`, is replaced by a copy without them, and the caller's error object is not changed. The copy
 * keeps the class, code and other fields. Any other error is passed on as it is.
 */
export async function withAddressMaskedInCopy(
  input: FetchInput,
  send: () => Promise<Response>,
  init?: RequestInit,
): Promise<Response> {
  try {
    return await send();
  } catch (error) {
    throw orAsItIs(error, () => {
      const address = addressMask(input);
      const headers = askedHeadersMask(input, init);
      return maskedCopy(error, (text) => headers(address?.(text) ?? text), 0);
    });
  }
}

/** `fetchImpl`, called as it is, with its errors as {@link withAddressMaskedInCopy} gives them. */
export function withAddressMaskedInErrors(fetchImpl: typeof fetch): typeof fetch {
  return ((input: FetchInput, init?: RequestInit) =>
    withAddressMaskedInCopy(input, () => fetchImpl(input, init), init)) as typeof fetch;
}

/** `masked()`, or `error` when reading it throws (a getter of its own), so that failure never replaces the one that happened. */
function orAsItIs(error: unknown, masked: () => unknown): unknown {
  try {
    return masked();
  } catch {
    return error;
  }
}

/** Changes the text of `error` and of its causes in place, so its class, code and identity stay. */
function maskInPlace(error: unknown, input: FetchInput): void {
  const mask = addressMask(input);
  let current = error;
  for (
    let depth = 0;
    mask !== undefined && depth < MAX_CAUSES && current instanceof Error;
    depth += 1
  ) {
    for (const field of ["message", "stack", "input"] as const) {
      const text: unknown = Reflect.get(current, field);
      if (typeof text === "string" && mask(text) !== text) Reflect.set(current, field, mask(text));
    }
    current = current.cause;
  }
}

/** A code such as `ECONNREFUSED` or `UND_ERR_SOCKET` names a kind of failure, and decides whether a call is sent again. */
function isSystemCode(key: PropertyKey, value: string): boolean {
  return key === "code" && /^(?:E[A-Z_]+|UND_ERR_[A-Z_]+)$/.test(value);
}

/** `error` itself when neither it nor a cause quotes the address; otherwise a copy with every text of its own masked. */
function maskedCopy(error: unknown, mask: Mask, depth: number): unknown {
  if (typeof error === "string") return mask(error);
  if (!(error instanceof Error) || depth >= MAX_CAUSES) return error;
  const cause = maskedCopy(error.cause, mask, depth + 1);
  const texts = [error.message, error.stack, ...Object.values(error)];
  if (
    cause === error.cause &&
    texts.every((text) => typeof text !== "string" || mask(text) === text)
  )
    return error;
  if (error instanceof DOMException) return new DOMException(mask(error.message), error.name);
  const copy = new Error(mask(error.message));
  Object.setPrototypeOf(copy, Object.getPrototypeOf(error) as object);
  for (const key of Reflect.ownKeys(error)) {
    if (key === "message" || key === "stack") continue;
    const own = Object.getOwnPropertyDescriptor(error, key)!;
    if (key === "cause") own.value = cause;
    else if (typeof own.value === "string" && !isSystemCode(key, own.value))
      own.value = mask(own.value);
    Object.defineProperty(copy, key, own);
  }
  copyGetters(error, copy, mask);
  Object.defineProperty(copy, "stack", {
    value: mask(error.stack ?? ""),
    writable: true,
    configurable: true,
  });
  return carryOneKeyGatewayEvidence(error, copy);
}

/** A getter of the error's class may read a private field, which the copy does not have: the copy gets the value instead. */
function copyGetters(error: Error, copy: Error, mask: Mask): void {
  let proto = Reflect.getPrototypeOf(error);
  while (proto !== null && proto !== Error.prototype && proto !== Object.prototype) {
    for (const key of Reflect.ownKeys(proto)) {
      if (Object.hasOwn(copy, key) || !Reflect.getOwnPropertyDescriptor(proto, key)?.get) continue;
      try {
        const value: unknown = Reflect.get(error, key);
        Object.defineProperty(copy, key, {
          value: typeof value === "string" ? mask(value) : value,
          writable: true,
          configurable: true,
        });
      } catch {
        // it throws on the original too
      }
    }
    proto = Reflect.getPrototypeOf(proto);
  }
}

/** Replaces what stands before the host in `input`, as written and as the URL parser writes it; undefined when it holds no name or password. */
function addressMask(input: FetchInput): Mask | undefined {
  const address = typeof input === "string" ? input : input instanceof URL ? input.href : input.url;
  if (!address.includes("@")) return undefined;
  const secret = new Set<string>();
  if (URL.canParse(address)) {
    const url = new URL(address);
    if (url.username === "" && url.password === "") return undefined; // an "@" in the path
    secret.add(beforeHost(url.href));
    if (beforeHost(address) !== "") secret.add(beforeHost(address));
  }
  // It does not parse (a password with a "/" or "#" in it), or the parser reads it in a way this does not: up to the last "@".
  if (secret.size === 0 || ![...secret].some((part) => address.includes(part)))
    secret.add(address.slice(0, address.lastIndexOf("@") + 1));
  return (text) => {
    let shown = text;
    for (const part of secret)
      shown = shown
        .split(part)
        .join(`${/^https?:/i.exec(part)?.[0].concat("//") ?? ""}[redacted]@`);
    return shown;
  };
}

/** The scheme, name and password of a URL that holds them, up to and with the `@` before its host. */
function beforeHost(address: string): string {
  const start = /^[a-z][a-z0-9+.-]*:[\\/]*/i.exec(address)?.[0].length ?? 0;
  const length = address.slice(start).search(/[\\/?#]/);
  const authority = length < 0 ? address.slice(start) : address.slice(start, start + length);
  return address.slice(0, start + authority.lastIndexOf("@") + 1);
}
