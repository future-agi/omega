/**
 * Line mode's orchestration-script progress: while a run is live its chip is the label of the turn's activity
 * line, and when it settles one line is printed (`script osr-… done · 2 done · 1 failed · 9s`). The bridge is built
 * once per session and bound to each turn's activity, the way member-tool-bridge.ts binds its sinks.
 */
import type { ChatActiveTurnActivity } from "../chat/active-turn-activity.js";
import { fitOrchestrationChipText, ORCHESTRATION_CHIP_TOOL_NAME, watchOrchestrationRunChips, type OrchestrationChipWatchOptions } from "../chat/orchestration-script-chip.js";
import type { OrchestrationRunRegistry } from "../chat/orchestration-script-registry.js";
import { chatOutputColumns } from "../chat/terminal-io.js";
import type { ChatCommandIo } from "../chat/types.js";
import { writeOut } from "../chat/utils.js";

export interface OrchestrationChipLineTurn {
  readonly activity: ChatActiveTurnActivity;
  readonly io: ChatCommandIo;
  readonly json: boolean;
}

export interface OrchestrationChipLineBridge {
  /** Binds the chip to this turn's activity line; call the returned function when the turn ends. */
  readonly beginTurn: (turn: OrchestrationChipLineTurn) => () => void;
  readonly dispose: () => void;
}

export function createOrchestrationChipLineBridge(
  registry: OrchestrationRunRegistry | undefined,
  options: OrchestrationChipWatchOptions = {}
): OrchestrationChipLineBridge {
  let current: OrchestrationChipLineTurn | undefined;
  const dispose = watchOrchestrationRunChips(registry, {
    onChip: (_run, chip) => {
      if (current === undefined || current.json) return;
      current.activity.set({ phase: "tool", toolName: ORCHESTRATION_CHIP_TOOL_NAME, progress: chip });
    },
    onSettled: (_run, line) => {
      if (current === undefined || current.json) return;
      current.activity.stop();
      const columns = chatOutputColumns(current.io);
      const row = `  ${line}`;
      const fitted = columns === undefined ? row : fitOrchestrationChipText(row, columns);
      const indent = "  ".slice(0, Math.max(0, columns ?? 2));
      writeOut(current.io, `\n${fitted}\n${indent}`);
      current.activity.set({ phase: "tool", toolName: ORCHESTRATION_CHIP_TOOL_NAME });
    }
  }, {
    getColumns: () => {
      const columns = current === undefined ? undefined : chatOutputColumns(current.io);
      // Leave space for the spinner, activity state and turn number.
      return columns === undefined ? undefined : Math.max(1, columns - 24);
    },
    ...options
  });
  return {
    beginTurn: (turn) => {
      const previous = current;
      current = turn;
      return () => {
        if (current === turn) current = previous;
      };
    },
    dispose
  };
}
