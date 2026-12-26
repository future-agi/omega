import { Box, Text, useInput } from "ink";
import type { MigrationPlan } from "../../../migrate/types.js";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { asAnswerKey } from "../terminal-input-guard.js";
import { asDesignerThemeTokens } from "../themes.js";
import type { WithTheme } from "../types.js";
import { boundedOverlayWidth } from "./overlay-width.js";
import { usePromptClock } from "./use-shown-ms.js";

export interface MigrateWizardOverlayProps extends WithTheme {
  readonly plan: MigrationPlan;
  readonly statusMessage?: string;
  readonly lastBackupId?: string;
  readonly columns?: number;
  readonly onDryRun?: () => void;
  readonly onApply?: () => void;
  readonly onRollback?: () => void;
  readonly onClose?: () => void;
}

function clip(text: string, width: number): string {
  if (text.length <= width) return text.padEnd(width);
  return `${text.slice(0, Math.max(1, width - 1))}…`;
}

interface WizardKey {
  readonly escape?: boolean;
  readonly return?: boolean;
  readonly ctrl?: boolean;
  readonly meta?: boolean;
}

export type MigrateWizardAction = "apply" | "dry-run" | "rollback" | "close" | "noop";

/** Pure key dispatch for the wizard's one-key actions. */
export function migrateWizardAction(ch: string, key: WizardKey, armed: boolean): MigrateWizardAction {
  if (key.escape === true || (key.ctrl === true && ch === "c")) { return "close"; }
  if (key.ctrl === true || key.meta === true) { return "noop"; }
  // `/migrate` opens on Enter, so Enter, `a` and `r` (all of which write files) wait for the arming delay.
  if (key.return === true || ch === "a" || ch === "A") { return armed ? "apply" : "noop"; }
  if (ch === "r" || ch === "R") { return armed ? "rollback" : "noop"; }
  if (ch === "d" || ch === "D") { return "dry-run"; }
  return "noop";
}

/**
 * Interactive `/migrate` 1-Command Migration Wizard Overlay.
 * Shows detected setups side-by-side (`SOURCE -> OMEGA TARGET`), guarantees read-only source files,
 * and supports Dry-Run preview, Atomic Apply with timestamped backup, and 1-click Rollback.
 */
export function MigrateWizardOverlay({
  theme,
  plan,
  statusMessage,
  lastBackupId,
  columns,
  onDryRun,
  onApply,
  onRollback,
  onClose
}: MigrateWizardOverlayProps) {
  const tokens = asDesignerThemeTokens(theme);
  const clock = usePromptClock("migrate");

  useInput(
    (ch, inkKey) => {
      const key = asAnswerKey(inkKey, ch);
      const armed = consentShortcutsArmed({
        shownMs: clock.shownMs(),
        strayText: false,
        arrivalBarrier: false,
        keyHeld: clock.keyHeld()
      });
      const action = migrateWizardAction(ch, key, armed);
      if (action === "close") {
        onClose?.();
      } else if (action === "apply") {
        onApply?.();
      } else if (action === "dry-run") {
        onDryRun?.();
      } else if (action === "rollback") {
        onRollback?.();
      }
    },
    { isActive: onApply !== undefined || onDryRun !== undefined || onRollback !== undefined || onClose !== undefined }
  );

  const width = boundedOverlayWidth(columns, 114);
  // A server runs a command: each one is shown, and its whole command.
  const shown = plan.rows.filter((row, index) => index < 10 || row.category === "mcp");
  const hidden = plan.rows.length - shown.length;

  return (
    <Box
      flexDirection="column"
      borderStyle="round"
      borderColor={tokens.modalBorder}
      backgroundColor={tokens.modalBg}
      paddingX={2}
      paddingY={1}
      {...(width !== undefined ? { width } : {})}
    >
      <Box>
        <Text color={tokens.highlight} bold>{"Ω 1-Command Zero-Friction Migration Wizard"}</Text>
        <Text color={tokens.muted}>{`  (${plan.selectedSources.length} source${plan.selectedSources.length === 1 ? "" : "s"} · ${plan.rows.length} item${plan.rows.length === 1 ? "" : "s"})`}</Text>
      </Box>

      <Box marginTop={1} flexDirection="column">
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Detected  : "}</Text>
          {plan.selectedSources.length > 0 ? (
            <Text color={tokens.accentBright} bold>{plan.selectedSources.join(" · ")}</Text>
          ) : (
            <Text color={tokens.warn}>{"None detected in workspace or home"}</Text>
          )}
        </Text>
        <Text wrap="truncate-end">
          <Text color={tokens.muted}>{"Guarantee : "}</Text>
          <Text color={tokens.success} bold>{"READ-ONLY source files"}</Text>
          <Text color={tokens.muted}>{" · Timestamped backup in .omega/backups/ · 1-click rollback"}</Text>
        </Text>
        {plan.mcpServers.length > 0 ? (
          <Text color={tokens.muted} wrap="truncate-end">{"MCP servers also go to your own Omega settings, with the keys they use"}</Text>
        ) : null}
      </Box>

      {plan.rows.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          <Text color={tokens.accent} bold wrap="truncate-end">
            {`${clip("SOURCE", 13)} │ ${clip("IMPORT ITEM", 24)} → ${clip("OMEGA TARGET", 24)} │ DETAIL`}
          </Text>
          <Text color={tokens.border} wrap="truncate-end">
            {`${"─".repeat(13)}─┼─${"─".repeat(24)}───${"─".repeat(24)}─┼─${"─".repeat(28)}`}
          </Text>
          {shown.map((row, idx) => (
            <Text key={`${row.sourceId}-${row.fromDisplay}-${idx}`} wrap={row.category === "mcp" ? "wrap" : "truncate-end"}>
              <Text color={tokens.accentBright}>{clip(row.sourceLabel, 13)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={tokens.text}>{clip(row.fromDisplay, 24)}</Text>
              <Text color={tokens.highlight}>{" → "}</Text>
              <Text color={tokens.success} bold>{clip(row.toTarget, 24)}</Text>
              <Text color={tokens.border}>{" │ "}</Text>
              <Text color={tokens.muted}>{row.detail}</Text>
            </Text>
          ))}
          {hidden > 0 ? (
            <Text color={tokens.warn} wrap="truncate-end">
              {`${hidden} more item${hidden === 1 ? " is" : "s are"} not shown here: omega migrate detect lists all of them`}
            </Text>
          ) : null}
        </Box>
      ) : null}

      {lastBackupId ? (
        <Box marginTop={1}>
          <Text color={tokens.success} wrap="truncate-end">
            {`✓ Backup ready: ${lastBackupId}  (press [r] for 1-click rollback)`}
          </Text>
        </Box>
      ) : null}

      {statusMessage ? (
        <Box marginTop={1}>
          <Text color={tokens.accentBright} bold wrap="truncate-end">
            {statusMessage}
          </Text>
        </Box>
      ) : null}

      <Box marginTop={1}>
        <Text color={tokens.dim}>
          {"[d] dry-run preview · [Enter / a] atomic apply · [r] 1-click rollback · [Esc] close"}
        </Text>
      </Box>
    </Box>
  );
}
