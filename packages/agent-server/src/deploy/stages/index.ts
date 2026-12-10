// The image-stage registry: one concern, the ordered list of stages a deployment's dependency image is made
// of, and planning them for a project. A new stage is a module beside these and one line in IMAGE_STAGES; the
// generator lays out whatever is planned, in this order (the base first: what later stages build on).

import type { ImageStage, StageContext, StagePlan } from "./types.js";
import { nodeDependenciesStage } from "./node-dependencies.js";
import { pythonDependenciesStage } from "./python-dependencies.js";
import { systemStage } from "./system.js";

export const IMAGE_STAGES: readonly ImageStage[] = [
  systemStage,
  nodeDependenciesStage,
  pythonDependenciesStage
];

/** Every stage's plan for the project, in registry order; stages with nothing to do are left out. */
export function planStages(context: StageContext, stages: readonly ImageStage[] = IMAGE_STAGES): StagePlan[] {
  const ids = new Set<string>();
  for (const stage of stages) {
    if (!/^[a-z][a-z0-9-]{0,30}$/.test(stage.id) || stage.id === "base" || ids.has(stage.id)) throw new Error(`Image stage id ${JSON.stringify(stage.id)} is not a unique lowercase name.`);
    ids.add(stage.id);
  }
  return stages.flatMap((stage) => {
    const plan = stage.plan(context);
    if (plan !== undefined && plan.id !== stage.id) throw new Error(`Image stage ${stage.id} planned as ${plan.id}.`);
    return plan === undefined ? [] : [plan];
  });
}
