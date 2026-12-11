// The image-stage registry and the dependency image generator: what each stage plans for a project, the
// Dockerfile laid out from the plans (the generator names no stage, so a new one is a module and a line), and
// the key that decides reuse: it moves with the runtime, a stage's inputs or the generator, and nothing else.

import { createHash } from "node:crypto";
import { cp, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { EMPTY_BUILD_CONFIG } from "../build-config.js";
import { planInstall } from "../deps/install-plan.js";
import { readPackageManifest } from "../deps/package-manifest.js";
import { DEPENDENCY_KEY_LABEL, dependencyImage, dependencyImageKey, dependencyImageTag } from "./generator.js";
import { IMAGE_STAGES, planStages } from "./index.js";
import { installCommand } from "./node-dependencies.js";
import type { ImageStage, StagePlan } from "./types.js";

const FIXTURES = fileURLToPath(new URL("../deps/fixtures/", import.meta.url));
let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-stages-"));
  await cp(path.join(FIXTURES, "package.fixture.json"), path.join(root, "package.json"));
  await cp(path.join(FIXTURES, "npm-lock.fixture.json"), path.join(root, "package-lock.json"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

const context = (build = EMPTY_BUILD_CONFIG) => ({ root, build, manifest: readPackageManifest(root).manifest! });

describe("the image-stage registry", () => {
  it("lists the system stage before the stages that install on top of it", () => {
    expect(IMAGE_STAGES.map((stage) => stage.id)).toEqual(["system", "node", "python"]);
  });

  it("plans only the stages a project needs", () => {
    expect(planStages(context()).map((plan) => plan.id)).toEqual(["node"]);
    expect(planStages(context({ systemPackages: ["jq"], dockerfileLines: [] })).map((plan) => plan.id)).toEqual(["system", "node"]);
    expect(planStages({ root, build: EMPTY_BUILD_CONFIG })).toEqual([]);
  });

  it("renders wolfi system packages with apk and no apt-get", () => {
    const plans = planStages(context({ imageDistro: "wolfi", systemPackages: ["jq", "curl=8.10.1-r0"], dockerfileLines: [] }));
    const system = plans.find((plan) => plan.id === "system")!;
    expect(system.base).toEqual(["RUN apk add --no-cache jq curl=8.10.1-r0"]);
    expect(system.summary).toContain("apk");
    const image = dependencyImage({ from: "wolfi-runtime", fromId: "sha256:rt", plans, labels: {} });
    expect(image.dockerfile).toContain("\nRUN apk add --no-cache jq curl=8.10.1-r0\n");
    expect(image.dockerfile).not.toContain("apt-get");
  });

  it("keeps Debian system output, summary and key byte-identical for default and explicit distro", () => {
    const build = { systemPackages: ["jq", "curl=8.10.1-r0"], dockerfileLines: ["ENV TZ=UTC"] };
    for (const imageDistro of [undefined, "debian"] as const) {
      const system = planStages(context({ ...build, ...(imageDistro === undefined ? {} : { imageDistro }) })).find((plan) => plan.id === "system")!;
      expect(system.base).toEqual([
        "RUN apt-get update \\",
        " && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends jq curl=8.10.1-r0 \\",
        " && rm -rf /var/lib/apt/lists/*",
        "ENV TZ=UTC"
      ]);
      expect(system.key).toBe('{"systemPackages":["jq","curl=8.10.1-r0"],"dockerfileLines":["ENV TZ=UTC"]}');
      expect(system.summary).toBe("system: 2 system package(s) (jq, curl=8.10.1-r0) and 1 extra Dockerfile line(s)");
    }
  });

  it("keys wolfi system stages distinctly from Debian with the same inputs", () => {
    const build = { systemPackages: ["jq"], dockerfileLines: ["ENV TZ=UTC"] };
    const debian = planStages(context(build));
    const wolfi = planStages(context({ ...build, imageDistro: "wolfi" }));
    expect(wolfi[0]!.key).not.toBe(debian[0]!.key);
    expect(JSON.parse(wolfi[0]!.key)).toEqual({ ...build, imageDistro: "wolfi" });
    expect(dependencyImageKey("sha256:rt", wolfi)).not.toBe(dependencyImageKey("sha256:rt", debian));
    expect(wolfi[0]!.base).toEqual(["RUN apk add --no-cache jq", "ENV TZ=UTC"]);
  });

  it("omits empty wolfi stages and preserves extra lines without an apk install", () => {
    expect(planStages(context({ ...EMPTY_BUILD_CONFIG, imageDistro: "wolfi" })).map((plan) => plan.id)).toEqual(["node"]);
    const build = { imageDistro: "wolfi" as const, systemPackages: [], dockerfileLines: ["ENV TZ=UTC"] };
    const system = planStages(context(build))[0]!;
    expect(system.base).toEqual(["ENV TZ=UTC"]);
    expect(system.summary).toBe("system: 1 extra Dockerfile line(s)");
  });

  it("installs frozen and production only, with the manager's pinned version", () => {
    expect(installCommand({ manager: "npm", managerVersion: null })).toBe("npm ci --omit=dev --no-audit --no-fund --loglevel=warn");
    expect(installCommand({ manager: "npm", managerVersion: null, lockfile: null })).toBe("npm install --omit=dev --no-audit --no-fund --loglevel=warn");
    expect(installCommand({ manager: "pnpm", managerVersion: "9.15.9" })).toMatch(/^corepack pnpm@9\.15\.9 install --frozen-lockfile --prod /);
    expect(installCommand({ manager: "yarn", managerVersion: "1.22.22" })).toMatch(/^corepack yarn@1\.22\.22 install --frozen-lockfile --production /);
    const node = planStages(context())[0]!;
    expect(node.files).toHaveProperty("package.json");
    expect(node.files).toHaveProperty("package-lock.json");
    expect(node.summary).toMatch(/^npm: 1 production dependency from package-lock\.json \(lockfile digest [0-9a-f]{12}\)$/);
  });

  it("plans a cached node dependency stage for @future-agi/omega-core on a packaged CLI runtime (locked and unlocked)", async () => {
    const coreDeps = { "@future-agi/omega-core": "^1.0.0" };
    await writeFile(path.join(root, "package.json"), `${JSON.stringify({ type: "module", dependencies: coreDeps }, null, 2)}\n`);
    await writeFile(path.join(root, "package-lock.json"), `${JSON.stringify({
      lockfileVersion: 3,
      packages: { "": { dependencies: coreDeps }, "node_modules/@future-agi/omega-core": { version: "1.0.0" } }
    }, null, 2)}\n`);

    const lockedPlans = planStages({ root, build: EMPTY_BUILD_CONFIG, manifest: readPackageManifest(root).manifest!, runtimeProvidesPublishedCore: false });
    expect(lockedPlans.map((plan) => plan.id)).toEqual(["node"]);
    const lockedSpec = dependencyImage({ from: "omega-serve-runtime:local", fromId: "sha256:pkg", plans: lockedPlans, labels: { "org.omega.deploy.name": "order-support" } });
    expect(lockedSpec.dockerfile).toContain("RUN npm ci --omit=dev --no-audit --no-fund --loglevel=warn");
    expect(lockedSpec.dockerfile).toContain("COPY --from=node /srv/omega/stage/node/node_modules /srv/omega/app/node_modules");
    expect(Object.keys(lockedSpec.files).sort()).toEqual(["stages/node/package-lock.json", "stages/node/package.json"]);

    await rm(path.join(root, "package-lock.json"));
    const unlockedPlans = planStages({ root, build: EMPTY_BUILD_CONFIG, manifest: readPackageManifest(root).manifest!, runtimeProvidesPublishedCore: false });
    expect(unlockedPlans.map((plan) => plan.id)).toEqual(["node"]);
    expect(unlockedPlans[0]!.summary).toMatch(/^npm: 1 production dependency from package\.json \(manifest digest [0-9a-f]{12}\)$/);
    const unlockedSpec = dependencyImage({ from: "omega-serve-runtime:local", fromId: "sha256:pkg", plans: unlockedPlans, labels: { "org.omega.deploy.name": "order-support" } });
    expect(unlockedSpec.dockerfile).toContain("RUN npm install --omit=dev --no-audit --no-fund --loglevel=warn");
    expect(unlockedSpec.dockerfile).toContain("COPY --from=node /srv/omega/stage/node/node_modules /srv/omega/app/node_modules");
    expect(Object.keys(unlockedSpec.files)).toEqual(["stages/node/package.json"]);
    expect(unlockedSpec.key).not.toBe(lockedSpec.key);
  });

  it("replaces the frozen node install with build.install exec argv and keeps the quiet environment", () => {
    const build = { ...EMPTY_BUILD_CONFIG, install: ["npm", "install", "--omit=dev", "--ignore-scripts"] };
    const node = planStages(context(build)).find((plan) => plan.id === "node")!;
    expect(node.builder).toEqual([
      "ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false",
      'RUN ["npm","install","--omit=dev","--ignore-scripts"]'
    ]);
    expect(node.summary).toContain("custom install command");
    const original = planStages(context()).find((plan) => plan.id === "node")!;
    expect(node.files).toEqual(original.files);
    expect(node.final).toEqual(original.final);
  });

  it("keys a custom node install by the lockfile digest and its exact argv", () => {
    const build = { ...EMPTY_BUILD_CONFIG, install: ["npm", "ci", "--ignore-scripts"] };
    const input = context(build);
    const install = planInstall(root, input.manifest)!;
    const node = planStages(input).find((plan) => plan.id === "node")!;
    expect(node.key).toBe(createHash("sha256").update(JSON.stringify([install.digest, build.install])).digest("hex"));
    expect(node.key).not.toBe(install.digest);
    expect(planStages(input).find((plan) => plan.id === "node")!.key).toBe(node.key);
    const changed = { ...build, install: [...build.install, "--omit=dev"] };
    const changedPlans = planStages(context(changed));
    expect(changedPlans.find((plan) => plan.id === "node")!.key).not.toBe(node.key);
    expect(dependencyImageKey("sha256:rt", changedPlans)).not.toBe(dependencyImageKey("sha256:rt", [node]));
  });

  it("preserves the default node builder and lockfile key when build.install is absent", () => {
    const input = context();
    const install = planInstall(root, input.manifest)!;
    const node = planStages(input).find((plan) => plan.id === "node")!;
    expect(node.builder).toEqual([
      "ENV CI=true COREPACK_ENABLE_DOWNLOAD_PROMPT=0 npm_config_update_notifier=false npm_config_fund=false npm_config_audit=false",
      "RUN npm ci --omit=dev --no-audit --no-fund --loglevel=warn"
    ]);
    expect(node.key).toBe(install.digest);
  });

  it("still requires a lockfile when build.install is set", async () => {
    await rm(path.join(root, "package-lock.json"));
    const build = { ...EMPTY_BUILD_CONFIG, install: ["npm", "install"] };
    expect(() => planStages(context(build))).toThrow(/has no lockfile/);
  });

  it("refuses a git dependency unless git is a system package, before anything is built", async () => {
    await rm(path.join(root, "package-lock.json"));
    const pkg = JSON.parse(await readFile(path.join(root, "package.json"), "utf8"));
    pkg.dependencies.zod = "github:colinhacks/zod#v3.23.8";
    await writeFile(path.join(root, "package.json"), JSON.stringify(pkg));
    const lock = await readFile(path.join(FIXTURES, "yarn-lock.fixture.txt"), "utf8");
    await writeFile(path.join(root, "yarn.lock"), lock.replace("zod@^3.23.8:", '"zod@github:colinhacks/zod#v3.23.8":'));
    expect(() => planStages(context())).toThrow(/zod comes from git, and the deploy image has no git\. Add "git" to build\.systemPackages/);
    expect(planStages(context({ systemPackages: ["git"], dockerfileLines: [] })).map((plan) => plan.id)).toEqual(["system", "node"]);
    expect(() => planStages(context({ ...EMPTY_BUILD_CONFIG, imageDistro: "wolfi" }))).toThrow(/deploy image has no git/);
    for (const git of ["git", "git=2.47.1-r0"]) {
      expect(planStages(context({ imageDistro: "wolfi", systemPackages: [git], dockerfileLines: [] })).map((plan) => plan.id)).toEqual(["system", "node"]);
    }
  });

  it("refuses a registry that is not one: ids must be unique names, and a stage plans under its own id", () => {
    const stage = (id: string, planned = id): ImageStage => ({ id, plan: () => ({ id: planned, files: {}, key: "k", summary: id }) });
    expect(() => planStages(context(), [stage("a"), stage("a")])).toThrow("is not a unique lowercase name");
    expect(() => planStages(context(), [stage("base")])).toThrow("is not a unique lowercase name");
    expect(() => planStages(context(), [stage("a", "b")])).toThrow("Image stage a planned as b");
  });
});

describe("the dependency image generator", () => {
  const plans = (): StagePlan[] => planStages(context({ systemPackages: ["jq"], dockerfileLines: ["ENV TZ=UTC"] }));
  const labels = { "org.omega.deploy.name": "x" };

  it("builds FROM the runtime: labels first, a root base, one builder per stage, node_modules only in the final image", () => {
    const spec = dependencyImage({ from: "omega-serve-runtime:local", fromId: "sha256:rt", plans: plans(), labels });
    const lines = spec.dockerfile.split("\n").filter((line) => line !== "" && !line.startsWith("#"));
    expect(lines.slice(0, 3)).toEqual(["FROM omega-serve-runtime:local AS base", `LABEL org.omega.deploy.name="x" ${DEPENDENCY_KEY_LABEL}="${spec.key}"`, "USER root"]);
    expect(lines).toContain(" && DEBIAN_FRONTEND=noninteractive apt-get install --yes --no-install-recommends jq \\");
    expect(lines).toContain("ENV TZ=UTC");
    const builder = lines.indexOf("FROM base AS node");
    expect(lines.slice(builder, builder + 3)).toEqual(["FROM base AS node", "WORKDIR /srv/omega/stage/node", "COPY stages/node/ ./"]);
    expect(lines.slice(-5)).toEqual([
      "RUN npm ci --omit=dev --no-audit --no-fund --loglevel=warn", "FROM base",
      "COPY --from=node /srv/omega/stage/node/node_modules /srv/omega/app/node_modules", "WORKDIR /data", "USER node"
    ]);
    expect(Object.keys(spec.files).sort()).toEqual(["stages/node/package-lock.json", "stages/node/package.json"]);
    expect(dependencyImageTag("omega-deploy-x", spec.key)).toBe(`omega-deploy-x:deps-${spec.key.slice(0, 16)}`);
  });

  it("keys the image by the runtime and every stage's inputs, and nothing else", () => {
    const base = dependencyImageKey("sha256:rt", plans());
    expect(dependencyImageKey("sha256:rt", plans())).toBe(base);
    expect(dependencyImageKey("sha256:other-runtime", plans())).not.toBe(base);
    const changed = plans().map((plan) => plan.id === "node" ? { ...plan, key: `${plan.key}x` } : plan);
    expect(dependencyImageKey("sha256:rt", changed)).not.toBe(base);
    // The summary and the labels are presentation: they do not move the key.
    expect(dependencyImageKey("sha256:rt", plans().map((plan) => ({ ...plan, summary: "renamed" })))).toBe(base);
  });

  it("refuses a stage file that is not a plain file name, and an empty plan list", () => {
    const bad: StagePlan = { id: "node", files: { "../escape": "x" }, key: "k", summary: "s" };
    expect(() => dependencyImage({ from: "r", fromId: "i", plans: [bad], labels })).toThrow("not a plain file name");
    expect(() => dependencyImage({ from: "r", fromId: "i", plans: [], labels })).toThrow("at least one planned stage");
  });
});
