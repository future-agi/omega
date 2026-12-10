// The dependency image's Dockerfile and build context, from planned stages: one concern, text only. The
// image is FROM the serve runtime: a shared `base` (as root, with every stage's base lines), one builder per
// stage that has one, then the final image takes what each builder made and runs as `node` again in /data,
// as the runtime does. Its key is the digest of the generator's version, the runtime image's ID and every
// stage's key: the same key always describes the same image, so a deploy whose key is already tagged on
// the host reuses the image (and so its layers) instead of installing again.

import { createHash } from "node:crypto";
import { STAGE_DIR_IN_IMAGE, type StagePlan } from "./types.js";

/** Bumped whenever the layout below changes, so an image built by an older layout is never taken for this one. */
export const STAGE_GENERATOR_VERSION = "1";
export const DEPENDENCY_KEY_LABEL = "org.omega.deploy.dependencies";

export interface DependencyImageSpec {
  /** sha256 hex of what the image holds. */
  readonly key: string;
  readonly dockerfile: string;
  /** Build-context files other than the Dockerfile, by context path (`stages/node/package.json`). */
  readonly files: Readonly<Record<string, string>>;
  readonly summaries: readonly string[];
}

export interface DependencyImageOptions {
  /** The image it is built FROM (the serve runtime) and that image's ID, which the key includes. */
  readonly from: string;
  readonly fromId: string;
  readonly plans: readonly StagePlan[];
  /** Labels for every image the build leaves (the deployment's); the key label is added. */
  readonly labels: Readonly<Record<string, string>>;
}

export function dependencyImageKey(fromId: string, plans: readonly StagePlan[]): string {
  return createHash("sha256").update(JSON.stringify([STAGE_GENERATOR_VERSION, fromId, plans.map((plan) => [plan.id, plan.key])])).digest("hex");
}

export function dependencyImage(options: DependencyImageOptions): DependencyImageSpec {
  if (options.plans.length === 0) throw new Error("A dependency image needs at least one planned stage.");
  const key = dependencyImageKey(options.fromId, options.plans);
  const labels = labelLine({ ...options.labels, [DEPENDENCY_KEY_LABEL]: key });
  const files: Record<string, string> = {};
  const lines = [
    `# The dependencies of an Omega deployment (${options.plans.map((plan) => plan.id).join(", ")}), built FROM the serve runtime.`,
    `# Key ${key}: the generator version, the runtime image and every stage's inputs.`,
    // The labels come first in every stage: the classic builder commits an image per instruction, and
    // teardown finds a deployment's images, intermediate ones included, by these labels.
    `FROM ${options.from} AS base`,
    labels,
    "USER root",
    ...options.plans.flatMap((plan) => plan.base ?? [])
  ];
  for (const plan of options.plans) {
    for (const [name, content] of Object.entries(plan.files)) {
      if (!/^[A-Za-z0-9_][A-Za-z0-9._-]*$/.test(name)) throw new Error(`Image stage ${plan.id} names a context file ${JSON.stringify(name)} that is not a plain file name.`);
      files[`stages/${plan.id}/${name}`] = content;
    }
    if (plan.builder === undefined) continue;
    lines.push(
      `FROM base AS ${plan.id}`,
      `WORKDIR ${STAGE_DIR_IN_IMAGE}/${plan.id}`,
      ...(Object.keys(plan.files).length === 0 ? [] : [`COPY stages/${plan.id}/ ./`]),
      ...plan.builder
    );
  }
  lines.push("FROM base", ...options.plans.flatMap((plan) => plan.final ?? []), "WORKDIR /data", "USER node", "");
  return { key, dockerfile: lines.join("\n"), files, summaries: options.plans.map((plan) => plan.summary) };
}

/** The tag a deployment's dependency image gets: its repository and the key's first 16 hex digits. */
export function dependencyImageTag(repository: string, key: string): string {
  return `${repository}:deps-${key.slice(0, 16)}`;
}

function labelLine(labels: Readonly<Record<string, string>>): string {
  return `LABEL ${Object.entries(labels).map(([name, value]) => `${name}=${JSON.stringify(value)}`).join(" ")}`;
}
