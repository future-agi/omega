import { useEffect } from "react";
import {
  formatShortApprovalId,
  type FutureAgiMcpActionRequired,
  type FutureAgiMcpActionResolution,
} from "../../futureagi-mcp-denials.js";
import { useLiveState } from "../live-state.js";
import { usePickerInput } from "../picker-input.js";
import type { WithTheme } from "../types.js";
import { ChoiceView } from "./ChoiceScreen.js";

export interface GatewayActionCardProps extends WithTheme {
  readonly required: FutureAgiMcpActionRequired;
  readonly signal?: AbortSignal;
  readonly columns?: number;
  readonly openBrowser: (url: string) => unknown;
  readonly onResolve: (resolution: FutureAgiMcpActionResolution) => void;
}

type CardAction = "open_and_wait" | "retry" | "cancel";

interface CardChoice {
  readonly action: CardAction;
  readonly line: { readonly words: string; readonly more?: string };
}

/**
 * 1-click prompt for Future AGI MCP Gateway `auth_required` (`connect_url`) and
 * `approval_required` (`approval_id` / `approve_url`) tool results, with clean retry
 * and AbortSignal turn-cancellation dismissal.
 */
export function GatewayActionCard({
  theme,
  required,
  signal,
  columns,
  openBrowser,
  onResolve,
}: GatewayActionCardProps) {
  const [opened, setOpened, liveOpened] = useLiveState(false);
  const [marked, setMarked, liveMarked] = useLiveState(0);

  useEffect(() => {
    if (signal === undefined) return;
    if (signal.aborted) {
      onResolve({ action: "cancel" });
      return;
    }
    const onAbort = (): void => onResolve({ action: "cancel" });
    signal.addEventListener("abort", onAbort, { once: true });
    return () => signal.removeEventListener("abort", onAbort);
  }, [signal, onResolve]);

  const actionUrl = required.kind === "auth_required" ? required.connectUrl : required.approveUrl;
  const shortApproval =
    required.kind === "approval_required" && required.approvalId !== undefined
      ? formatShortApprovalId(required.approvalId)
      : undefined;

  const choicesFor = (hasOpened: boolean): readonly CardChoice[] => {
    const out: CardChoice[] = [];
    if (actionUrl !== undefined && !hasOpened) {
      out.push({
        action: "open_and_wait",
        line: {
          words:
            required.kind === "auth_required"
              ? `Connect ${required.app} in browser`
              : "Approve action in browser",
          more: actionUrl,
        },
      });
    }
    out.push({
      action: "retry",
      line: {
        words:
          required.kind === "auth_required"
            ? hasOpened
              ? `Retry ${required.toolName} now`
              : "Already connected — retry now"
            : required.approvalId !== undefined
              ? "Retry with approval"
              : "Retry action",
      },
    });
    if (actionUrl !== undefined && hasOpened) {
      out.push({
        action: "open_and_wait",
        line: { words: "Open browser link again", more: actionUrl },
      });
    }
    out.push({
      action: "cancel",
      line: { words: "Cancel", more: "Return action-required result to chat" },
    });
    return out;
  };

  const choices = choicesFor(opened);
  const clamped = choices.length === 0 ? 0 : Math.min(marked, choices.length - 1);

  usePickerInput((ch, key) => {
    if (key.escape || (key.ctrl && ch === "c")) {
      onResolve({ action: "cancel" });
      return "closed";
    }
    const rows = choicesFor(liveOpened());
    const last = Math.max(0, rows.length - 1);
    const at = Math.min(liveMarked(), last);
    if (key.upArrow) {
      setMarked(at === 0 ? last : at - 1);
      return;
    }
    if (key.downArrow) {
      setMarked(at === last ? 0 : at + 1);
      return;
    }
    if (key.return) {
      const picked = rows[at];
      if (picked === undefined) return;
      if (picked.action === "open_and_wait" && actionUrl !== undefined) {
        void Promise.resolve(openBrowser(actionUrl)).catch(() => undefined);
        setOpened(true);
        setMarked(0);
        return;
      }
      if (picked.action === "retry") {
        onResolve(
          required.kind === "approval_required" && required.approvalId !== undefined
            ? { action: "retry", approvalId: required.approvalId }
            : { action: "retry" },
        );
        return "closed";
      }
      onResolve({ action: "cancel" });
      return "closed";
    }
  });

  const title = required.kind === "auth_required" ? `Connect ${required.app}` : "Approve action";
  const notes =
    required.kind === "auth_required"
      ? [
          required.message,
          ...(opened
            ? ["Opened in browser. Finish connecting, then press Enter to retry."]
            : actionUrl !== undefined
              ? ["Press Enter to open in browser, then retry cleanly."]
              : [`Run /connect ${required.app}, then retry.`]),
        ]
      : [
          required.message,
          ...(shortApproval !== undefined ? [`Approval ID: ${shortApproval}`] : []),
          ...(opened
            ? ["Opened approval page. Once approved, press Enter to retry."]
            : actionUrl !== undefined
              ? ["Press Enter to open approval in browser, then retry."]
              : ["Approve in Future AGI Console, then press Enter to retry."]),
        ];

  return (
    <ChoiceView
      theme={theme}
      title={title}
      notes={notes}
      lines={choices.map((c) => c.line)}
      marked={clamped}
      columns={columns}
    />
  );
}
