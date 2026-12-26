import { runFeatures, type FeaturesCommandResult } from "./feature-command.js";
import { resetFeatures, undoFeatureReset } from "./feature-reset.js";

export type { FeaturesCommandResult } from "./feature-command.js";

/** `omega features`, `omega config` and `/features` with every subcommand, for callers that have the full CLI loaded. */
export function runFeaturesCommand(
  argv: readonly string[],
  options: {
    readonly env?: Readonly<Record<string, string | undefined>>;
    readonly workspaceRoot?: string;
  } = {},
): FeaturesCommandResult {
  return runFeatures({ resetFeatures, undoFeatureReset }, argv, options);
}
