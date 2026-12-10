// What Rerun from this step would do, as Try this call shows it (STUDIO-10X §6.13, rule 13: the plan before the button):
// one concern, pure. The lines are the fork preview's (fork/fork-words.ts, over the server's dry run), with one change.
// The dry run is asked with no setting changed, so its "Next:" line calls the step the try is for "(unchanged)", right
// above a button that reruns that step with the tried settings. Here that line says what the button does, in the dry
// run's words (§6.11, lane L2): "Runs again with new settings: Writer", and any step beside it that runs next too.

import type { StudioForkPlan } from "@omega/studio-protocol/client";
import { previewLines, type NodeNamer, type PreviewLine } from "../fork/fork-words.js";

export function tryPlanLines(plan: StudioForkPlan, nodeId: string, nameOf: NodeNamer = (id) => id): PreviewLine[] {
  const lines = previewLines(plan, nameOf);
  if (!plan.frontier.includes(nodeId)) return lines;
  const beside = plan.frontier.filter((id) => id !== nodeId);
  const next: PreviewLine = {
    id: "next",
    pieces: [
      { text: "Runs again with new settings: " }, { text: nameOf(nodeId), code: true, strong: true },
      ...(beside.length === 0 ? [] : [
        { text: ". Runs next beside it: " },
        ...beside.flatMap((id, at) => [...(at === 0 ? [] : [{ text: ", " }]), { text: nameOf(id), code: true }])
      ])
    ]
  };
  return lines.map((line) => (line.id === "next" ? next : line));
}
