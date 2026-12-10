// The images of one local deploy, built on Docker: one concern. The dependency image (planned stages,
// stages/generator.ts) is built once per key and reused while its key is unchanged, so a redeploy with the
// same lockfile installs nothing and its project image shares the dependency layers; then the project image
// (bundle, SBOM, deployment stamp) FROM it or FROM the runtime; then the SBOM read back out of that image.
// Build contexts live under the deployment's ignored record directory and are removed afterwards.

import { createHash } from "node:crypto";
import { mkdirSync, mkdtempSync, realpathSync, rmSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { ProjectBundle } from "./bundle.js";
import { buildProgress } from "./build-progress.js";
import { dockerOk, DockerError, type DockerRunner } from "./docker-runner.js";
import { BUNDLE_FILE_IN_CONTEXT } from "./dockerfile.js";
import { containerDockerfile, containerImageOf } from "./container-dockerfile.js";
import { recordBuildLog } from "./local-docker-buildlog.js";
import { deploymentLabels, LABELS, LocalDeployError, localNames, recordDirectory } from "./local-record.js";
import { parseSbom, SBOM_COLLECTOR, SBOM_COLLECTOR_FILE, SBOM_FILE_IN_IMAGE, sbomDigest, type SbomSummary } from "./sbom.js";
import { DEPENDENCY_KEY_LABEL, dependencyImage, dependencyImageTag } from "./stages/generator.js";
import type { StagePlan } from "./stages/types.js";

export interface DependencyImage {
  readonly image: string;
  readonly key: string;
  /** True when an image with this key was already on the host, so nothing was installed. */
  readonly reused: boolean;
  /** How long building it took (the dependency install, mostly); null when it was reused. */
  readonly installSeconds: number | null;
  readonly summaries: readonly string[];
}

export interface DeploymentRef { readonly root: string; readonly prefix: string; readonly name: string }

/**
 * The deployment's build labels with this project's owner (the realpath hash the namespace check stamps on what it creates):
 * they are the Dockerfile's first instruction, so a container a failed classic build step leaves carries them as proof.
 */
function buildLabels(ref: DeploymentRef, extra: Readonly<Record<string, string>> = {}): Record<string, string> {
  return deploymentLabels(ref.prefix, ref.name, { ...extra, [LABELS.owner]: createHash("sha256").update(realpathSync(ref.root)).digest("hex") });
}

/** A build context under the deployment's record directory, removed when `use` is done. */
async function withContext<T>(ref: DeploymentRef, label: string, files: Readonly<Record<string, string | Buffer>>, use: (context: string) => Promise<T>): Promise<T> {
  const parent = recordDirectory(ref.root, ref.name);
  mkdirSync(parent, { recursive: true, mode: 0o700 });
  const context = mkdtempSync(path.join(parent, `build-${label}-`));
  try {
    for (const [name, content] of Object.entries(files)) {
      mkdirSync(path.dirname(path.join(context, name)), { recursive: true });
      writeFileSync(path.join(context, name), content);
    }
    return await use(context);
  } finally {
    rmSync(context, { recursive: true, force: true });
  }
}

/** The deployment's dependency image for these stages, built unless an image with the same key is tagged. */
export async function ensureDependencyImage(options: {
  readonly docker: DockerRunner; readonly ref: DeploymentRef; readonly runtimeImage: string; readonly runtimeId: string;
  readonly plans: readonly StagePlan[]; readonly log: (line: string) => void; readonly now?: () => number;
  /** Labels in place of the deployment's, for an image that is not the deployment's (one `omega deploy build` makes). */
  readonly labels?: Readonly<Record<string, string>>;
  /** The tag for a key, in place of the deployment's repository (default `<prefix>-<name>:deps-<key>`). */
  readonly tag?: (key: string) => string;
}): Promise<DependencyImage> {
  const { docker, ref, log } = options;
  const now = options.now ?? (() => performance.now());
  const spec = dependencyImage({
    from: options.runtimeImage, fromId: options.runtimeId, plans: options.plans, labels: options.labels ?? buildLabels(ref)
  });
  const image = options.tag?.(spec.key) ?? dependencyImageTag(localNames(ref.prefix, ref.name).repository, spec.key);
  for (const summary of spec.summaries) log(`Dependencies: ${summary}`);
  const existing = await docker(["image", "inspect", "--format", `{{index .Config.Labels "${DEPENDENCY_KEY_LABEL}"}}`, image]);
  if (existing.code === 0 && existing.stdout.trim() === spec.key) {
    log(`Reusing the dependency image ${image} (nothing changed since it was built)`);
    return { image, key: spec.key, reused: true, installSeconds: null, summaries: spec.summaries };
  }
  log(`Building the dependency image ${image}`);
  const started = now();
  await withContext(ref, "deps", { Dockerfile: spec.dockerfile, ...spec.files }, async (context) => {
    try { await dockerOk(docker, ["build", "--force-rm", "--tag", image, context], { timeoutMs: 15 * 60_000, onLine: buildProgress(log) }); }
    catch (error) {
      if (!(error instanceof DockerError)) throw error;
      const output = `${error.result?.stdout ?? ""}${error.result?.stderr ?? ""}`;
      throw new LocalDeployError(`Installing the project's dependencies failed (${spec.summaries.join("; ")}). The build said:\n` +
        output.trim().split("\n").slice(-25).join("\n"), output);
    }
  });
  const installSeconds = Math.round((now() - started) / 100) / 10;
  log(`Built the dependency image in ${installSeconds} s`);
  return { image, key: spec.key, reused: false, installSeconds, summaries: spec.summaries };
}

export interface ProjectImagePlan {
  readonly image: string;
  /** The image it is built FROM: the dependency image, or the runtime. */
  readonly from: string;
  readonly name: string;
  readonly revision: number;
  readonly studio: boolean;
  readonly prefix: string;
  /** Validated project build argv, run after the bundle is added. */
  readonly buildCommand?: readonly string[];
  /**
   * Labels in place of the deployment's (its prefix, name, revision and bundle digest), for an image that is not the
   * deployment's: one `omega deploy build` makes, which no teardown may select.
   */
  readonly labels?: Readonly<Record<string, string>>;
}

export async function buildProjectImage(docker: DockerRunner, root: string, bundle: ProjectBundle, plan: ProjectImagePlan, log?: (line: string) => void): Promise<void> {
  const labels = plan.labels ?? buildLabels({ root, prefix: plan.prefix, name: plan.name }, { [LABELS.revision]: String(plan.revision), [LABELS.bundle]: bundle.sha256 });
  const dockerfile = containerDockerfile({
    runtimeImage: plan.from, name: plan.name, revision: plan.revision, studio: plan.studio, labels,
    ...(plan.buildCommand === undefined ? {} : { buildCommand: plan.buildCommand })
  }, containerImageOf(root));
  await withContext({ root, prefix: plan.prefix, name: plan.name }, `r${plan.revision}`,
    { [BUNDLE_FILE_IN_CONTEXT]: bundle.archive, Dockerfile: dockerfile, [SBOM_COLLECTOR_FILE]: SBOM_COLLECTOR },
    async (context) => {
      // A deployment's own build keeps its output per revision (local-docker-buildlog.ts); omega deploy build's labelled one does not.
      const kept = plan.labels === undefined ? recordBuildLog(root, plan.name, plan.revision) : undefined;
      const progress = log === undefined ? undefined : buildProgress(log);
      try { await dockerOk(docker, projectBuildArgs(plan.image, context), { timeoutMs: 10 * 60_000, ...(kept === undefined && progress === undefined ? {} : { onLine: (line: string) => { kept?.line(line); progress?.(line); } }) }); }
      finally { kept?.finish(); }
    });
}

/** A new revision's image from another revision's: `FROM <image>` plus this deployment's labels for the new revision, no project files. */
export async function relabelImage(docker: DockerRunner, ref: DeploymentRef, from: string, plan: { readonly image: string; readonly revision: number; readonly bundleSha256: string }): Promise<void> {
  const labels = buildLabels(ref, { [LABELS.revision]: String(plan.revision), [LABELS.bundle]: plan.bundleSha256 });
  // The stamp a managed boot takes its identity from (OMEGA_DEPLOY_REVISION) moves with the labels, as in a built image.
  const dockerfile = `FROM ${from}\nLABEL ${Object.entries(labels).map(([key, value]) => `${key}=${JSON.stringify(value)}`).join(" ")}\n` +
    `ENV OMEGA_DEPLOY_REVISION=${plan.revision}\n`;
  await withContext(ref, `r${plan.revision}`, { Dockerfile: dockerfile }, (context) => dockerOk(docker, projectBuildArgs(plan.image, context), { timeoutMs: 10 * 60_000 }));
}

/**
 * `docker build` arguments for a project image: a tag and the context, no `--label` (the classic builder
 * commits an image per `--label`, each with only some of them, which teardown could not find; the labels
 * are in the Dockerfile's first instruction instead). `--force-rm` makes the classic builder remove a step's
 * container even when the step fails; BuildKit runs steps without containers and accepts the flag as a no-op.
 */
export function projectBuildArgs(image: string, context: string): string[] {
  return ["build", "--force-rm", "--tag", image, context];
}

/** Reads the SBOM out of a built image (no network, nothing of the project runs) and keeps it beside the record. */
export async function readImageSbom(docker: DockerRunner, ref: DeploymentRef, image: string, revision: number): Promise<SbomSummary> {
  const text = await dockerOk(docker, ["run", "--rm", "--network", "none", "--entrypoint", "cat", image, SBOM_FILE_IN_IMAGE]);
  const sbom = parseSbom(text);
  const file = path.join(recordDirectory(ref.root, ref.name), `sbom-r${revision}.json`);
  writeFileSync(file, text, { mode: 0o600 });
  return { file, sha256: sbomDigest(text), runtimePackages: sbom.runtime.length, projectPackages: sbom.project.length };
}
