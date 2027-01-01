import { Box, Text } from "ink";
import { cellWidth, cutToCells } from "../../cell-width.js";
import { withShortKeys } from "../../typed-keys.js";
import { rolesOf } from "../theme.js";
import type { WithTheme } from "../types.js";

/**
 * Visible 3-row Queue vs Steer rolling preview strip rendered directly above the composer
 * (adopted from Codex `pending_input_preview.rs` + Hermes PR `#180684`).
 *
 * Explicitly separates:
 *  - **Steers**: injected after the next tool call (`Esc to send now`), plus rejected steer indicators
 *  - **Queued follow-ups**: waiting for end of turn (`  ↳ `, `↑` to pop back into composer for editing)
 */

export const QUEUED_MESSAGES_DEFAULT_MAX_ROWS = 3;
export const STEER_SECTION_HEADER = "Steers · after next tool call · Esc to send now";
export const STEER_SECTION_HEADER_FALLBACK = "Steers · after next tool call";
export const QUEUED_SECTION_HEADER = "Queued follow-ups · ↑ edit last";
export const QUEUED_ITEM_PREFIX = "  ↳ ";
export const STEER_ITEM_PREFIX = "  ↪ ";
export const REJECTED_STEER_PREFIX = "  ✗ ";

export interface PendingSteerPreviewItem {
  readonly id?: string | number;
  readonly text: string;
  readonly rejected?: boolean;
  readonly reason?: string;
}

export interface QueuedFollowUpPreviewItem {
  readonly id?: string | number;
  readonly text: string;
  /** True when restored from an earlier session and held until explicitly edited/moved. */
  readonly isHeld?: boolean;
}

export interface QueuedMessagesProps extends WithTheme {
  readonly steers?: readonly PendingSteerPreviewItem[];
  readonly queued?: readonly QueuedFollowUpPreviewItem[];
  readonly columns?: number;
  /** Rolling row cap per section (defaults to 3). */
  readonly maxRows?: number;
  /** True when the active turn can absorb a steer immediately on Esc. */
  readonly canSteerNow?: boolean;
  /** Optional custom edit hint for queued follow-ups (defaults to `↑ edit last`). */
  readonly editHint?: string;
}

export interface QueuedMessagesRow {
  readonly key: string;
  readonly text: string;
  readonly tone: "steer" | "rejected" | "queued" | "held" | "overflow";
}

export interface QueuedMessagesSection {
  readonly kind: "steers" | "queued";
  readonly header: string;
  readonly rows: readonly QueuedMessagesRow[];
  readonly overflowCount: number;
}

export interface QueuedMessagesPreview {
  readonly sections: readonly QueuedMessagesSection[];
  readonly totalSteers: number;
  readonly totalQueued: number;
}

function cleanOneLine(text: string): string {
  return withShortKeys(text.slice(0, 4_096)).replace(/\s+/gu, " ").trim();
}

function clipRow(prefix: string, body: string, suffix: string, width: number): string {
  const safeWidth = Math.max(16, Math.floor(width));
  const full = `${prefix}${body}${suffix}`;
  if (cellWidth(full) <= safeWidth) {
    return full;
  }
  const avail = Math.max(4, safeWidth - cellWidth(prefix) - cellWidth(suffix) - 1);
  return `${prefix}${cutToCells(body, avail)}…${suffix}`;
}

/**
 * Pure projection for the 3-row rolling Queue vs Steer preview strip.
 * Returns `undefined` when both lists are empty so the strip occupies zero rows while idle.
 */
export function buildQueuedMessagesPreview(input: {
  readonly steers?: readonly PendingSteerPreviewItem[];
  readonly queued?: readonly QueuedFollowUpPreviewItem[];
  readonly columns?: number;
  readonly maxRows?: number;
  readonly canSteerNow?: boolean;
  readonly editHint?: string;
}): QueuedMessagesPreview | undefined {
  const steers = (input.steers ?? []).filter((item) => cleanOneLine(item.text).length > 0);
  const queued = (input.queued ?? []).filter((item) => cleanOneLine(item.text).length > 0);
  if (steers.length === 0 && queued.length === 0) {
    return undefined;
  }
  const width = Math.max(20, Math.floor(input.columns ?? 80));
  const cap = Math.max(1, Math.floor(input.maxRows ?? QUEUED_MESSAGES_DEFAULT_MAX_ROWS));
  const sections: QueuedMessagesSection[] = [];

  if (steers.length > 0) {
    const visible = steers.slice(-cap);
    const overflowCount = Math.max(0, steers.length - visible.length);
    const rows: QueuedMessagesRow[] = visible.map((item, idx) => {
      const body = cleanOneLine(item.text);
      const suffix =
        item.rejected === true
          ? ` (rejected${item.reason ? `: ${cleanOneLine(item.reason)}` : ""})`
          : "";
      const prefix = item.rejected === true ? REJECTED_STEER_PREFIX : STEER_ITEM_PREFIX;
      return {
        key: `steer-${item.id ?? idx}`,
        text: clipRow(prefix, body, suffix, width),
        tone: item.rejected === true ? "rejected" : "steer",
      };
    });
    if (overflowCount > 0) {
      rows.push({
        key: "steer-overflow",
        text: clipRow(
          "  ",
          `+${overflowCount} earlier steer${overflowCount === 1 ? "" : "s"}`,
          "",
          width,
        ),
        tone: "overflow",
      });
    }
    const header =
      input.canSteerNow === false ? STEER_SECTION_HEADER_FALLBACK : STEER_SECTION_HEADER;
    sections.push({
      kind: "steers",
      header: cellWidth(header) > width ? cutToCells(header, width) : header,
      rows,
      overflowCount,
    });
  }

  if (queued.length > 0) {
    const visible = queued.slice(0, cap);
    const overflowCount = Math.max(0, queued.length - visible.length);
    const heldCount = queued.filter((item) => item.isHeld === true).length;
    const rows: QueuedMessagesRow[] = visible.map((item, idx) => {
      const body = cleanOneLine(item.text);
      const suffix = item.isHeld === true ? " (held)" : "";
      return {
        key: `queued-${item.id ?? idx}`,
        text: clipRow(QUEUED_ITEM_PREFIX, body, suffix, width),
        tone: item.isHeld === true ? "held" : "queued",
      };
    });
    if (overflowCount > 0) {
      rows.push({
        key: "queued-overflow",
        text: clipRow("  ", `… +${overflowCount} more queued`, "", width),
        tone: "overflow",
      });
    }
    const editLabel = input.editHint ?? "↑ edit last";
    const heldSuffix = heldCount > 0 ? ` · ${heldCount} held` : "";
    const rawHeader = `Queued follow-ups (${queued.length}) · ${editLabel}${heldSuffix}`;
    sections.push({
      kind: "queued",
      header: cellWidth(rawHeader) > width ? cutToCells(rawHeader, width) : rawHeader,
      rows,
      overflowCount,
    });
  }

  return {
    sections,
    totalSteers: steers.length,
    totalQueued: queued.length,
  };
}

export function QueuedMessages({
  theme,
  steers,
  queued,
  columns = 80,
  maxRows = QUEUED_MESSAGES_DEFAULT_MAX_ROWS,
  canSteerNow = true,
  editHint,
}: QueuedMessagesProps) {
  const preview = buildQueuedMessagesPreview({
    ...(steers !== undefined ? { steers } : {}),
    ...(queued !== undefined ? { queued } : {}),
    columns,
    maxRows,
    canSteerNow,
    ...(editHint !== undefined ? { editHint } : {}),
  });
  if (preview === undefined) {
    return null;
  }
  const roles = rolesOf(theme);
  const colorFor = (tone: QueuedMessagesRow["tone"]): string => {
    switch (tone) {
      case "steer":
        return roles.accent;
      case "rejected":
        return roles.bad;
      case "held":
        return roles.waits;
      case "overflow":
        return roles.dim;
      default:
        return roles.text;
    }
  };
  return (
    <Box flexDirection="column" flexShrink={0} width={Math.max(1, Math.floor(columns))}>
      {preview.sections.map((section, sectionIndex) => (
        <Box key={section.kind} flexDirection="column" marginTop={sectionIndex > 0 ? 0 : 0}>
          <Text
            color={section.kind === "steers" ? roles.waits : roles.muted}
            bold={section.kind === "steers"}
          >
            {section.header}
          </Text>
          {section.rows.map((row) => (
            <Text key={row.key} color={colorFor(row.tone)}>
              {row.text}
            </Text>
          ))}
        </Box>
      ))}
    </Box>
  );
}
