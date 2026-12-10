import { ownField } from "./own-fields.js";

/** Messages are fixed locally; never pass a server message or an unrecognized code. */
export class StudioReplyError extends Error {}

async function boundedJson(response: Response): Promise<unknown> {
  const reader = response.body?.getReader(), chunks: Uint8Array[] = [];
  let size = 0;
  if (reader) try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      size += value.byteLength;
      if (size > 1048576) {
        await reader.cancel();
        throw new StudioReplyError("payload_too_large: Server response exceeds 1 MiB.");
      }
      chunks.push(value);
    }
  } finally { reader.releaseLock(); }
  return JSON.parse(Buffer.concat(chunks).toString("utf8")) as unknown;
}

function field(value: unknown, key: string): unknown {
  return value !== null && typeof value === "object" && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

export async function readStudioResponse(response: Response, codes: readonly string[]): Promise<unknown> {
  if (response.ok) return boundedJson(response);
  let code = "request_failed";
  try {
    const candidate = field(field(await boundedJson(response), "error"), "code");
    if (typeof candidate === "string" && codes.includes(candidate)) code = candidate;
  } catch { /* A missing, malformed, oversized or unreadable envelope cannot erase the HTTP status. */ }
  throw new StudioReplyError(`${code} (HTTP ${response.status})`);
}
