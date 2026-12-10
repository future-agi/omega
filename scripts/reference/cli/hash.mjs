import { createHash } from "node:crypto";

export function sha16(text) {
  return createHash("sha256").update(text).digest("hex").slice(0, 16);
}
