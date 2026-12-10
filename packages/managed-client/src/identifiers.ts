type CryptoLike = {
  readonly randomUUID?: () => string;
  readonly getRandomValues?: <T extends ArrayBufferView>(array: T) => T;
};

/**
 * A version 4 UUID from Web Crypto: `crypto.randomUUID()`, or `crypto.getRandomValues()` in a browser
 * page that is not a secure context (where randomUUID is missing). It throws without Web Crypto rather
 * than fall back to the clock or Math.random.
 */
export function createSdkUuid(): string {
  const cryptoRef = (globalThis as { crypto?: CryptoLike }).crypto;
  if (typeof cryptoRef?.randomUUID === "function") {
    return cryptoRef.randomUUID();
  }
  if (typeof cryptoRef?.getRandomValues !== "function") {
    throw new Error("Web Crypto is required to generate an Omega SDK identifier");
  }
  const bytes = new Uint8Array(16);
  cryptoRef.getRandomValues(bytes);
  bytes[6] = (bytes[6]! & 0x0f) | 0x40;
  bytes[8] = (bytes[8]! & 0x3f) | 0x80;
  const hex = Array.from(bytes, (byte) => byte.toString(16).padStart(2, "0")).join("");
  return `${hex.slice(0, 8)}-${hex.slice(8, 12)}-${hex.slice(12, 16)}-${hex.slice(16, 20)}-${hex.slice(20)}`;
}
