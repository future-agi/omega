// The server's request-body limit (`limits.maxBodyBytes` of its info), as the page checks a body against it before
// sending: a number only when the server said a usable one, else undefined (no limit to check).

export function maxBodyBytes(info: unknown): number | undefined {
  const limits = info !== null && typeof info === "object" && Object.hasOwn(info, "limits") ? (info as { limits: unknown }).limits : undefined;
  const max = limits !== null && typeof limits === "object" && Object.hasOwn(limits, "maxBodyBytes") ? (limits as { maxBodyBytes: unknown }).maxBodyBytes : undefined;
  return typeof max === "number" && Number.isFinite(max) && max > 0 ? max : undefined;
}
