import { maskExternalText, sanitizedTerminalText } from "../environment-variable-name.js";
import { redactApprovalVisibleText, redactSensitiveText } from "./sensitive-text-redaction.js";
import { countAddedRedactionSpans } from "./terminal-text-sanitizer.js";

/** Outside text for a note, a log or a list: {@link maskExternalText}'s order, then the credential and home folder rules. */
export function cleanExternalText(text: string): string {
  return maskExternalText(text, { shapes: redactSensitiveText });
}

/** Outside text shown with `shapes` as its last step, and how many places were hidden (a removed character is not one). */
export function externalTextWithCount(
  text: string,
  shapes: (text: string) => string,
  options: {
    readonly keepHidden?: boolean;
    readonly isAnswer?: boolean;
    readonly onScreen?: boolean;
  } = {},
): { readonly text: string; readonly maskedSpans: number } {
  const shown = maskExternalText(text, { ...options, shapes });
  const counted = countAddedRedactionSpans(text, shown);
  return {
    text: shown,
    maskedSpans:
      counted === 0 && shown !== (options.keepHidden === true ? text : sanitizedTerminalText(text))
        ? 1
        : counted,
  };
}

/** Outside text on an approval card: credentials are hidden, the files and folders it names are not. */
export function approvalTextWithCount(text: string): {
  readonly text: string;
  readonly maskedSpans: number;
} {
  return externalTextWithCount(text, redactApprovalVisibleText, { onScreen: true });
}
