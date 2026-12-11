// The contract of an image stage: one concern, types only. A stage looks at the project (its package.json,
// its lockfile, omega.studio.json's `build` key) and plans what the deployment's dependency image needs from
// it, or nothing. The generator (generator.ts) never names a stage: it lays out whatever the registry
// (index.ts) plans, so a new stage (Python, a monorepo's workspace packages) is one module and one line there.

import type { BuildConfig } from "../build-config.js";
import type { PackageManifest } from "../deps/package-manifest.js";

export interface StageContext {
  readonly root: string;
  /** The project's package.json, when it has one. */
  readonly manifest?: PackageManifest;
  readonly build: BuildConfig;
  /** Whether the serve runtime links published core packages (defaults to checkout detection). */
  readonly runtimeProvidesPublishedCore?: boolean;
}

export interface StagePlan {
  /** The stage's id: a Dockerfile stage name and the build-context directory `stages/<id>/`. */
  readonly id: string;
  /** Files the stage needs in the build context, under `stages/<id>/` (copied to its working directory). */
  readonly files: Readonly<Record<string, string>>;
  /**
   * Instructions added to the shared base every builder and the final image start from, run as root
   * (system packages, extra lines). A change here rebuilds everything after it.
   */
  readonly base?: readonly string[];
  /** A builder stage FROM the base, working in `/srv/omega/stage/<id>` with the stage's files: what it runs. */
  readonly builder?: readonly string[];
  /** Instructions in the final image that take what the builder made (`COPY --from=<id> ...`). */
  readonly final?: readonly string[];
  /** Everything that changes the stage's output, as text: hashed into the dependency image's key. */
  readonly key: string;
  /** One line for the deploy log ("npm: 2 packages from package-lock.json"). */
  readonly summary: string;
}

export interface ImageStage {
  readonly id: string;
  /** What the stage contributes for this project, or undefined when it has nothing to do. Refusals throw. */
  plan(context: StageContext): StagePlan | undefined;
}

/** Where a builder stage works and where installed dependencies live in the image. */
export const STAGE_DIR_IN_IMAGE = "/srv/omega/stage";
export const APP_NODE_MODULES_IN_IMAGE = "/srv/omega/app/node_modules";
