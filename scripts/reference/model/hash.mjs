import { createHash } from "node:crypto";

/** sha256, first 16 hex characters, of a string. */
export function sha16(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
