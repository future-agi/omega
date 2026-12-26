import { Box, Text } from "ink";
import type { MigrationPlan } from "../../../migrate/types.js";
import { cellWidth, cutToCells, padToCells } from "../../cell-width.js";
import { consentShortcutsArmed } from "../consent-gesture.js";
import { wasPressedAgain } from "../terminal-input-guard.js";
import type { WithTheme } from "../types.js";
import { notYet } from "./approval-keys.js";
import { ChoiceScreen } from "./ChoiceScreen.js";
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

/** The most rows that are listed. */
const LISTED = 10;

/**
 * `/migrate`: what another program left here that Omega can use, where each piece goes, and the ways on. Nothing is written before a line
 * is chosen, and a key that came before the screen could be read chooses none.
 */
export function MigrateWizardOverlay({ theme, plan, statusMessage, lastBackupId, columns, onDryRun, onApply, onRollback, onClose }: MigrateWizardOverlayProps) {
  const clock = usePromptClock("migrate");
  const found = plan.selectedSources.length > 0;
  const labels = [...new Set(plan.rows.map(({ sourceLabel }) => sourceLabel))];
  const names = labels.length > 0 ? labels : plan.selectedSources;
  const rows = plan.rows.slice(0, LISTED);
  const width = (texts: readonly string[], most: number): number => Math.min(most, Math.max(0, ...texts.map((text) => cellWidth(text))));
  const [from, to] = [width(rows.map((row) => row.fromDisplay), 32), width(rows.map((row) => row.toTarget), 32)];
  const cell = (text: string, cells: number): string => padToCells(cutToCells(text, cells), cells);
  return (
    <ChoiceScreen
      key={lastBackupId ?? "first"}
      theme={theme}
      columns={columns}
      title={found ? `Take over from ${[...(names.length > 1 ? [names.slice(0, -1).join(", ")] : []), names.at(-1)].join(" and ")}?` : "Nothing to take over was found"}
      notes={[
        ...(found ? ["Omega copies these. The files it reads stay as they are, and what it changes is backed up first."] : ["Omega looked in this folder and in your home folder."]),
        ...(plan.mcpServers.length > 0 ? ["Tool servers also go to your own Omega settings, with the keys they use."] : []),
      ]}
      lines={[
        ...(found ? [{ value: "apply" as const, words: "Yes, take them over" }, { value: "look" as const, words: "Look first, change nothing" }] : []),
        ...(lastBackupId !== undefined ? [{ value: "undo" as const, words: "Undo it", more: `backup ${lastBackupId}` }] : []),
        { value: "close" as const, words: lastBackupId !== undefined || !found ? "Close" : "Not now" },
      ]}
      marked={lastBackupId !== undefined ? "close" : "apply"}
      digits={false}
      letters={{ d: "look" }}
      tooEarly={(value, key) =>
        value === "look" || value === "close" || consentShortcutsArmed({ shownMs: clock.shownMs(), keyHeld: clock.keyHeld(), again: wasPressedAgain() })
          ? undefined
          : notYet(key, clock.shownMs())
      }
      onChoose={(value) => {
        if (value === "close") return onClose?.();
        if (value === "apply") onApply?.();
        else if (value === "look") onDryRun?.();
        else onRollback?.();
        return "stays";
      }}
      onBack={() => onClose?.()}
    >
      {rows.length > 0 ? (
        <Box marginTop={1} flexDirection="column">
          {rows.map((row, index) => (
            <Text key={`${row.sourceId}-${row.fromDisplay}-${index}`} color={theme.text} wrap="truncate-end">
              {`${cell(row.fromDisplay, from)} → ${cell(row.toTarget, to)}`}
              <Text color={theme.muted}>{`  ${row.detail}`}</Text>
            </Text>
          ))}
          {plan.rows.length > rows.length ? <Text color={theme.muted}>{`and ${plan.rows.length - rows.length} more`}</Text> : null}
        </Box>
      ) : null}
      {statusMessage !== undefined && statusMessage !== "" ? (
        <Box marginTop={1}>
          <Text color={theme.text} bold>
            {statusMessage}
          </Text>
        </Box>
      ) : null}
    </ChoiceScreen>
  );
}
