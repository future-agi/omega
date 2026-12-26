/**
 * What to say when a settings or credential file cannot be read. The JSON parser's own message quotes the text around
 * the fault, which can be a saved value, so a file that does not parse gets a fixed text; any other error keeps its own.
 */
export function jsonReadErrorText(error: unknown): string {
  if (error instanceof SyntaxError) return "invalid JSON";
  return error instanceof Error ? error.message : String(error);
}

/** Why a file could not be read, in words. */
export function fileReadReason(error: unknown): string {
  const code = typeof error === "object" && error !== null && "code" in error
    ? (error as { readonly code?: unknown }).code
    : undefined;
  if (code === "ENOENT") return "not found";
  if (code === "EACCES" || code === "EPERM") return "permission denied";
  if (code === "EISDIR") return "it is a directory";
  return typeof code === "string" ? `error ${code}` : "unknown error";
}
