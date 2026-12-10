/**
 * A flag or environment token file that is missing or unreadable is a usage mistake, not a failed request. The message
 * names only the flag or variable that selected the file: never its path, the OS message, or anything it holds.
 */
import { ownField } from "./own-fields.js";

const UNREADABLE_CODES: readonly string[] = ["ENOENT", "EACCES", "EISDIR", "ENOTDIR"];

/** The usage message for a token file that {@link isUnreadableTokenFile} refused; `source` is `--token-file` or the variable name. */
export function unreadableTokenFileMessage(source: string): string {
  return `Cannot read the token file named by ${source}.`;
}

/** True when a direct token-file read failed because the path is missing, a directory, through a non-directory, or not permitted. */
export function isUnreadableTokenFile(error: unknown): boolean {
  if (!(error instanceof Error) || !Object.hasOwn(error, "code")) return false;
  const code = ownField(error, "code");
  return typeof code === "string" && UNREADABLE_CODES.includes(code);
}
