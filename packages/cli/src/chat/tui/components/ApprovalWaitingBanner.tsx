import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, partHiddenFirst, sanitizeExternalTerminalText, withPartHiddenNote } from "../../terminal-text-sanitizer.js";
import { Box, Text } from "ink";
import { cellWidth, headOf } from "../../cell-width.js";
import type { TuiApprovalRequest, WithTheme } from "../types.js";

export interface ApprovalWaitingBannerProps extends WithTheme {
  readonly request: TuiApprovalRequest;
  readonly pendingCount: number;
  readonly columns: number;
  /**
   * Claude Code 2.1.339 draft-safe waiting mode: when the user has an active unsent draft in the
   * composer, render a calm non-stealing banner instead of hijacking typed keystrokes into y/n/1/2.
   */
  readonly hasComposerDraft?: boolean;
  /** Shortcut advertised for stashing the draft to answer immediately (default: `Ctrl+S`). */
  readonly stashShortcut?: string;
}

/**
 * Pure gate shared by `App.tsx` and `ApprovalOverlay`: true when an unsent composer draft should
 * defer interactive approval key capture to the non-stealing {@link ApprovalWaitingBanner}.
 */
export function shouldDeferApprovalForDraft(hasComposerDraft: boolean | undefined, draftText?: string): boolean {
  if (hasComposerDraft === true) return true;
  if (hasComposerDraft === false) return false;
  return draftText !== undefined && draftText.trim().length > 0;
}

/**
 * P1 — the approval that is waiting BEHIND an overlay that must keep the keyboard (a secret being
 * typed, the setup wizard) OR behind an unsent composer draft (`hasComposerDraft: true`). The turn
 * is blocked on it, so it may not be invisible: this line sits above that surface and says what is
 * waiting and how to reach it. Deliberately not interactive — every key stays where the user is typing.
 */
export function approvalWaitingBannerText(
  request: TuiApprovalRequest,
  pendingCount: number,
  columns: number,
  options?: { readonly hasComposerDraft?: boolean; readonly stashShortcut?: string }
): string {
  const count = pendingCount > 1 ? `${pendingCount} approvals are` : "an approval is";
  const isDraftWaiting = options?.hasComposerDraft === true;
  const stash = options?.stashShortcut ?? "Ctrl+S";
  const lead = isDraftWaiting
    ? `⚠ Approval waiting (${pendingCount > 1 ? `${pendingCount} pending` : "1 pending"}): `
    : `⚠ Omega is blocked — ${count} waiting: `;
  const tail = isDraftWaiting
    ? ` · send, clear, or ${stash} stash draft to answer`
    : " · finish or esc this to answer it";
  const room = Math.max(12, columns - 2 - lead.length - tail.length);
  const line = sanitizeExternalTerminalText(request.command).replace(/\s+/g, " ").trim();
  const summary = request.hidesPart === true ? partHiddenFirst(withPartHiddenNote(line)) : line;
  const clipped = cellWidth(summary) > room ? `${headOf(summary, room - 1).replace(/\s+\S*$/u, "")}…` : summary;
  const hidden = request.hasHiddenControlCharacters === true || hasHiddenApprovalText([request.command, request.detail, request.risk, request.factor, request.kind, request.takeover?.loginUrl])
    || hasHiddenApprovalText(request.takeover?.loginUrl, true);
  return `${lead}${clipped}${tail}${hidden ? `\n${APPROVAL_HIDDEN_TEXT_WARNING}` : ""}`;
}

export function ApprovalWaitingBanner({
  theme,
  request,
  pendingCount,
  columns,
  hasComposerDraft = false,
  stashShortcut,
}: ApprovalWaitingBannerProps) {
  return (
    <Box width={Math.max(1, columns)} flexShrink={0}>
      <Text color={theme.warn} bold wrap="wrap">
        {approvalWaitingBannerText(request, pendingCount, columns, {
          hasComposerDraft,
          ...(stashShortcut !== undefined ? { stashShortcut } : {}),
        })}
      </Text>
    </Box>
  );
}
