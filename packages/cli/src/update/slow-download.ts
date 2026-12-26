/**
 * The download of a new version over a slow connection. How long it takes depends on the connection, so it is given up when
 * nothing comes any more, and not because the whole takes long.
 */

/** Nothing comes for this long: the download is given up. */
export const DOWNLOAD_SILENCE_MS = 2 * 60_000;
/** The longest that a download may take in all, so that one byte now and then does not hold it open for ever. */
export const DOWNLOAD_LIMIT_MS = 60 * 60_000;
/** The same for the update that runs by itself: its lock counts as left behind after ten minutes. */
export const AUTO_DOWNLOAD_LIMIT_MS = 9 * 60_000;

/** Far more than a release has. A server that never ends would fill the memory otherwise. */
export const DOWNLOAD_MAX_BYTES = 500_000_000;

/** How many bytes have come, and how many there will be when the server says it. */
export type DownloadProgress = (received: number, total: number | undefined) => void;

const minutes = (ms: number): string => `${Math.round(ms / 60_000)} minutes`;

/** The bytes of the answer, or the text of `refuse` about its head. Throws when the connection fails or a limit is reached. */
export async function loadWhole(
  request: (signal: AbortSignal) => Promise<Response>,
  limits: { readonly silenceMs: number; readonly wholeMs: number; readonly bytes?: number },
  refuse: (response: Response) => string | undefined,
  onProgress?: DownloadProgress,
): Promise<Uint8Array | string> {
  const stop = new AbortController();
  const after = (ms: number, why: string): NodeJS.Timeout =>
    setTimeout(() => stop.abort(new Error(why)), ms);
  const silent = (): NodeJS.Timeout =>
    after(limits.silenceMs, `nothing came for ${minutes(limits.silenceMs)}`);
  const whole = after(limits.wholeMs, `it took longer than ${minutes(limits.wholeMs)}`);
  let silence = silent();
  try {
    const response = await request(stop.signal);
    const refusal = refuse(response);
    if (refusal !== undefined) {
      await response.body?.cancel().catch(() => undefined);
      return refusal;
    }
    const reader = response.body?.getReader();
    if (reader === undefined) return new Uint8Array(await response.arrayBuffer());
    // The length is the one on the wire: of a packed answer it says nothing about the bytes that come out.
    const length = response.headers.has("content-encoding")
      ? 0
      : Number(response.headers.get("content-length"));
    const total = Number.isSafeInteger(length) && length > 0 ? length : undefined;
    const parts: Uint8Array[] = [];
    let received = 0;
    for (;;) {
      const { done, value } = await reader.read();
      if (done) return Buffer.concat(parts, received);
      clearTimeout(silence);
      silence = silent();
      parts.push(value);
      received += value.byteLength;
      if (received > (limits.bytes ?? DOWNLOAD_MAX_BYTES))
        throw new Error("it is much larger than a release");
      onProgress?.(received, total);
    }
  } finally {
    clearTimeout(silence);
    clearTimeout(whole);
    stop.abort(); // Closes a connection that is still open after an error here; behind a finished download it does nothing.
  }
}

const FIRST_LINE_MS = 5_000;
const NEXT_LINE_MS = 15_000;
const inMegabytes = (bytes: number): string => (bytes / 1_000_000).toFixed(1);

/** Says every now and then how far a download is. One that ends in a few seconds gets no line. */
export function downloadLines(
  write: (line: string) => void,
  now: () => number = Date.now,
): DownloadProgress {
  let next = now() + FIRST_LINE_MS;
  return (received, total) => {
    if (now() < next) return;
    next = now() + NEXT_LINE_MS;
    const part =
      total === undefined || received > total
        ? `${inMegabytes(received)} MB`
        : `${inMegabytes(received)} of ${inMegabytes(total)} MB (${Math.floor((received / total) * 100)}%)`;
    write(`  downloading: ${part}\n`);
  };
}
