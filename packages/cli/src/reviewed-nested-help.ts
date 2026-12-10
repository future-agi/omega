import type { HelpSurface } from "./family-help-coverage.js";
import { benchOfficialCampaignHelp } from "./bench-official-campaign-help.js";

/** Explicit safe help surfaces the parent help cannot discover; not a recursive command walk.
 * `bench --help` names official-campaign without children, so generic group discovery misses it.
 * Use the wrapper's own pure help, independently of the complete reference being checked. */
export function reviewedNestedHelpSurfaces(family: string): readonly HelpSurface[] {
  return family === "bench"
    ? [{ words: ["bench", "official-campaign"], help: benchOfficialCampaignHelp() }]
    : [];
}
