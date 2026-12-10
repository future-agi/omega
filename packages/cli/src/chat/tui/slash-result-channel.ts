/**
 * slash-result-channel — where a slash command's RESULT actually lands.
 *
 * THE DEFECT THIS OWNS (OMEGA-QA-015 / QA-0067). `formatSlashCommandSilentReceipt` fires whenever a
 * registered command writes nothing to the command io. That is the right rule for a command whose
 * result IS its stdout. It is the wrong rule for a command that starts something: `/background
 * researcher …` starts a real lane, reports through the task surface, and correctly writes nothing to
 * the command io — so the TUI told the user, in an error card, that the command "produced no output"
 * while the lane it had just started was running and finishing. Success and failure on screen at once.
 *
 * THE RULE. A command may DECLARE that its result lands on another surface, or return an actual
 * pending model turn to the host. Only those observed channels suppress the no-output notice, so a
 * genuinely silent command still gets one. The declaration carries the verb that inspects that surface,
 * so the replacement copy points somewhere real instead of at `/help`.
 *
 * Pure copy + a lookup shape. No I/O, no registry import (the caller passes the resolved declaration),
 * so this stays testable and the registry keeps owning resolution.
 */

import type { ChatSlashResultChannel } from "../../chat-slash-registry.js";

export type { ChatSlashResultChannel };

/**
 * The receipt for a command that ran, wrote nothing to the command io, and DECLARED another channel.
 *
 * It states three separable facts and claims no outcome: the command ran, the result goes elsewhere,
 * and here is how to look. It deliberately does not say "started" or "succeeded" — this path cannot
 * observe either, and the async surface will report the real outcome itself.
 */
export function formatSlashResultElsewhereReceipt(line: string, channel: ChatSlashResultChannel): string {
  const token = line.trim().split(/\s+/)[0] ?? "";
  return [
    `${token} ran — its result reports on ${channel.surface}, not here.`,
    `${channel.inspect} shows the current status and result.`,
  ].join("\n");
}

/**
 * The gate between result receipts. A prepared model turn reports in this conversation; an explicit
 * channel points elsewhere; otherwise the no-output notice stands. Keep the rule here rather than as
 * an inline ternary at the dispatch site.
 */
export function slashSilentReceiptFor(
  line: string,
  channel: ChatSlashResultChannel | undefined,
  fallback: (line: string) => string,
  pendingTurnInput?: string,
): string {
  if (pendingTurnInput?.trim()) {
    const token = line.trim().split(/\s+/)[0] ?? "";
    return `Request accepted from ${token}. Follow progress and the answer in this conversation.`;
  }
  return channel === undefined ? fallback(line) : formatSlashResultElsewhereReceipt(line, channel);
}
