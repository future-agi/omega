// Image stage `node`: one concern, a project's npm dependencies. The install plan (deps/install-plan.ts)
// validates the lockfile first. The builder has package.json and the lockfile alone, not the project's source.
// By default it installs frozen, production-only dependencies; build.install replaces only that command.
// The final image takes the builder's node_modules and nothing else (no package manager cache).

import { createHash } from "node:crypto";
import { DependencyPlanError, planInstall, type InstallPlan } from "../deps/install-plan.js";
import { usesGit } from "../deps/package-manifest.js";
import { APP_NODE_MODULES_IN_IMAGE, STAGE_DIR_IN_IMAGE, type ImageStage, type StagePlan } from "./types.js";

const QUIET_ENV = "ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false";

/** The command the builder runs: a frozen, production-only install with the plan's manager and version (or `npm install --omit=dev` when unlocked). */
export function installCommand(plan: Pick<InstallPlan, "manager" | "managerVersion"> & { readonly lockfile?: string | null }): string {
  const via = (name: string) => plan.managerVersion === null ? name : `corepack ${name}@${plan.managerVersion}`;
  switch (plan.manager) {
    case "npm": return plan.lockfile === null
      ? "npm install --omit=dev --no-audit --no-fund --loglevel=warn"
      : "npm ci --omit=dev --no-audit --no-fund --loglevel=warn";
    case "pnpm": return `${via("pnpm")} install --frozen-lockfile --prod --store-dir /tmp/pnpm-store --config.package-import-method=copy --reporter=append-only`;
    case "yarn": return `${via("yarn")} install --frozen-lockfile --production --non-interactive --no-progress --cache-folder /tmp/yarn-cache`;
  }
}

export const nodeDependenciesStage: ImageStage = {
  id: "node",
  plan({ root, manifest, build, runtimeProvidesPublishedCore }): StagePlan | undefined {
    const install = planInstall(root, manifest, runtimeProvidesPublishedCore === undefined ? undefined : { runtimeProvidesPublishedCore });
    if (install === undefined) return undefined;
    if (install.needsGit && !build.systemPackages.some((name) => name === "git" || name.startsWith("git="))) {
      const names = Object.entries(install.packages).filter(([, spec]) => usesGit(spec)).map(([name]) => name);
      throw new DependencyPlanError([`${names.join(", ")} ${names.length === 1 ? "comes" : "come"} from git, and the deploy image has no git. ` +
        "Add \"git\" to build.systemPackages in omega.studio.json, then deploy again."]);
    }
    const count = Object.keys(install.packages).length;
    return {
      id: "node",
      files: install.files,
      builder: [QUIET_ENV, build.install === undefined ? `RUN ${installCommand(install)}` : `RUN ${JSON.stringify(build.install)}`],
      final: [`COPY --from=node ${STAGE_DIR_IN_IMAGE}/node/node_modules ${APP_NODE_MODULES_IN_IMAGE}`],
      key: build.install === undefined ? install.digest : createHash("sha256").update(JSON.stringify([install.digest, build.install])).digest("hex"),
      summary: `${install.manager}${install.managerVersion === null ? "" : ` ${install.managerVersion}`}: ${count} production ` +
        `dependenc${count === 1 ? "y" : "ies"} from ${install.lockfile ?? "package.json"} (${install.lockfile === null ? "manifest" : "lockfile"} digest ${install.digest.slice(0, 12)})` +
        (build.install === undefined ? "" : " (custom install command)")
    };
  }
};
