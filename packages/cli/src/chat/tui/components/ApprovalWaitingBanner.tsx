import { APPROVAL_HIDDEN_TEXT_WARNING, hasHiddenApprovalText, sanitizeExternalTerminalText } from "../../terminal-text-sanitizer.js";
import { Box, Text } from "ink";
import { cellWidth, headOf } from "../../cell-width.js";
import type { TuiApprovalRequest, WithTheme } from "../types.js";

export interface ApprovalWaitingBannerProps extends WithTheme {
  readonly request: TuiApprovalRequest;
  readonly pendingCount: number;
  readonly columns: number;
}

/**
 * P1 — the approval that is waiting BEHIND an overlay that must keep the keyboard (a secret being
 * typed, the setup wizard). The turn is blocked on it, so it may not be invisible: this line sits above
 * that overlay and says what is waiting and how to reach it. Deliberately not interactive — every key
 * still belongs to the overlay the user is in.
 */
export function approvalWaitingBannerText(request: TuiApprovalRequest, pendingCount: number, columns: number): string {
  const count = pendingCount > 1 ? `${pendingCount} approvals are` : "an approval is";
  const lead = `⚠ Omega is blocked — ${count} waiting: `;
  const tail = " · finish or esc this to answer it";
  const room = Math.max(12, columns - 2 - lead.length - tail.length);
  const summary = sanitizeExternalTerminalText(request.command).replace(/\s+/g, " ").trim();
  const clipped = cellWidth(summary) > room ? `${headOf(summary, room - 1).replace(/\s+\S*$/u, "")}…` : summary;
  const hidden = request.hasHiddenControlCharacters === true || hasHiddenApprovalText([request.command, request.detail, request.risk, request.factor, request.kind, request.takeover?.loginUrl])
    || hasHiddenApprovalText(request.takeover?.loginUrl, true);
  return `${lead}${clipped}${tail}${hidden ? `\n${APPROVAL_HIDDEN_TEXT_WARNING}` : ""}`;
}

export function ApprovalWaitingBanner({ theme, request, pendingCount, columns }: ApprovalWaitingBannerProps) {
  return (
    <Box width={Math.max(1, columns)} flexShrink={0}>
      <Text color={theme.warn} bold wrap="wrap">{approvalWaitingBannerText(request, pendingCount, columns)}</Text>
    </Box>
  );
}
