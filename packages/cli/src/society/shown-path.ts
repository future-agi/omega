import {
  hasHiddenApprovalText,
  stringifyTerminalSafeJson,
} from "../chat/terminal-text-sanitizer.js";

/** A path or an id a member chose, as one entry on one line: one with a control character is quoted, with it escaped. */
export function shownPath(name: string): string {
  return hasHiddenApprovalText(name) || /[\n\t]/u.test(name)
    ? stringifyTerminalSafeJson(name)
    : name;
}
