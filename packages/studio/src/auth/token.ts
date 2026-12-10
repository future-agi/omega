// The per-start token: one concern. A new 256-bit token is minted every time a server starts and lives
// only in this process's memory (a caller may opt in to writing it to a file). Requests are checked in
// constant time: both sides are hashed to equal-length digests before timingSafeEqual.

import { createHash, randomBytes, timingSafeEqual } from "node:crypto";
import { isStudioToken, studioTokenFromAuthorization } from "@omega/studio-protocol";

/** 32 random bytes, base64url (43 characters). */
export function mintStudioToken(): string {
  return randomBytes(32).toString("base64url");
}

export class StudioTokenCheck {
  private readonly digest: Buffer;

  constructor(readonly token: string) {
    if (!isStudioToken(token)) throw new Error("A Studio token is 32 random bytes in base64url (43 characters)");
    this.digest = sha256(token);
  }

  /** True when the `Authorization` header carries this server's token. */
  accepts(authorization: string | undefined): boolean {
    const presented = studioTokenFromAuthorization(authorization);
    if (presented === undefined) return false;
    return timingSafeEqual(sha256(presented), this.digest);
  }
}

function sha256(value: string): Buffer {
  return createHash("sha256").update(value, "utf8").digest();
}
