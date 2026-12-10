/** Bounds for a call to a peer we do not control: a peer that never answers, or never stops sending, cannot hold the caller. */

type ErrorFactory = (message: string) => Error;
const plain: ErrorFactory = (message) => new Error(message);

/**
 * Runs `run` with a signal that aborts when `timeoutMs` passes or the caller's `outer` signal aborts.
 * A timeout surfaces as an error from `makeError`; a caller abort rethrows the caller's own reason untouched.
 */
export async function withDeadline<T>(
  label: string,
  timeoutMs: number,
  outer: AbortSignal | undefined,
  run: (signal: AbortSignal) => Promise<T>,
  makeError: ErrorFactory = plain
): Promise<T> {
  const controller = new AbortController();
  let timedOut = false;
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort();
  }, timeoutMs);
  const onOuterAbort = (): void => controller.abort(outer?.reason);
  if (outer?.aborted === true) onOuterAbort();
  outer?.addEventListener("abort", onOuterAbort, { once: true });
  try {
    return await run(controller.signal);
  } catch (error) {
    if (timedOut && outer?.aborted !== true) {
      throw makeError(`${label} timed out after ${timeoutMs} ms.`);
    }
    throw error;
  } finally {
    clearTimeout(timer);
    outer?.removeEventListener("abort", onOuterAbort);
  }
}

/** Reads a body as text and refuses it, cancelling the stream, once it passes `maxBytes`. */
export async function readBoundedText(response: Response, maxBytes: number, label: string, makeError: ErrorFactory = plain): Promise<string> {
  if (response.body === null) return "";
  const reader = response.body.getReader();
  const decoder = new TextDecoder();
  let total = 0;
  let text = "";
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw makeError(`${label} is larger than ${maxBytes} bytes.`);
      }
      text += decoder.decode(value, { stream: true });
    }
    return text + decoder.decode();
  } finally {
    reader.releaseLock();
  }
}

/** Like {@link readBoundedText} but returns the raw bytes, so a caller can hash exactly what was downloaded. */
export async function readBoundedBytes(response: Response, maxBytes: number, label: string, makeError: ErrorFactory = plain): Promise<Uint8Array> {
  if (response.body === null) return new Uint8Array();
  const reader = response.body.getReader();
  const chunks: Uint8Array[] = [];
  let total = 0;
  try {
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => undefined);
        throw makeError(`${label} is larger than ${maxBytes} bytes.`);
      }
      chunks.push(value);
    }
    return Buffer.concat(chunks);
  } finally {
    reader.releaseLock();
  }
}
