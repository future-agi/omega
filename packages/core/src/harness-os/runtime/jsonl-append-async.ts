import { appendFile, type FileHandle } from "node:fs/promises";
import { withJsonlAppendBoundarySync } from "./jsonl-append-boundary.js";

export interface JsonlAsyncAppendOptions {
  /** Retain the caller's create mode. Existing file permissions are not changed. */
  readonly mode?: number;
  /** Caller owns this append-mode handle, its sync/close ordering and any serialization. */
  readonly handle?: FileHandle;
}

/**
 * Async append with precisely the same best-effort observed-tail boundary policy as
 * appendJsonlSync. The shared one-byte synchronous probe runs at append time, not at
 * module evaluation. It preserves existing bytes and falls back on probe errors.
 *
 * No fsync, parent creation, repair, lock or path/descriptor identity guarantee is
 * added here. In particular, the capability journal still syncs its own handle
 * before advancing its height; outboxes still do not sync. Callers must serialize
 * where required. This does not close probe/append races or power-loss durability.
 */
export async function appendJsonl(
  filePath: string,
  value: unknown,
  options: JsonlAsyncAppendOptions = {}
): Promise<void> {
  const line = Buffer.from(`${JSON.stringify(value)}\n`, "utf8");
  const data = withJsonlAppendBoundarySync(filePath, line);
  if (options.handle !== undefined) {
    await options.handle.writeFile(data);
  } else {
    await appendFile(filePath, data, { mode: options.mode ?? 0o666 });
  }
}
