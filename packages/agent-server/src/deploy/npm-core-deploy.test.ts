// Regression tests for Studio Deploy / `omega deploy --local-docker` on npm-backed
// `@future-agi/omega-core` projects when running from an installed/packaged CLI bundle
// (where the serve runtime inlines its own core and provides no importable node_modules).

import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { defaultRuntimeProvidesPublishedCore } from "./deps/install-plan.js";
import { localDockerImageContext } from "./image-build.js";
import { checkDeployProject } from "./project-check.js";

let root: string;

beforeEach(async () => {
  root = await mkdtemp(path.join(tmpdir(), "omega-npm-core-deploy-"));
  await writeFile(path.join(root, "agent.ts"), [
    'import { createOmega } from "@future-agi/omega-core";',
    'export const agent = createOmega({ id: "support", name: "Order Support", model: "echo", instructions: "Help customers." });',
    ""
  ].join("\n"));
  await writeFile(path.join(root, "omega.studio.json"), `${JSON.stringify({
    name: "order-support",
    entries: [{ id: "support", kind: "agent", module: "./agent.ts", export: "agent", label: "Order Support" }]
  }, null, 2)}\n`);
  await writeFile(path.join(root, "package.json"), `${JSON.stringify({
    name: "order-support",
    private: true,
    type: "module",
    dependencies: { "@future-agi/omega-core": "^1.0.0" }
  }, null, 2)}\n`);
  await writeFile(path.join(root, "package-lock.json"), `${JSON.stringify({
    name: "order-support",
    version: "1.0.0",
    lockfileVersion: 3,
    packages: {
      "": { name: "order-support", version: "1.0.0", dependencies: { "@future-agi/omega-core": "^1.0.0" } },
      "node_modules/@future-agi/omega-core": { version: "1.0.0" }
    }
  }, null, 2)}\n`);
});

afterEach(async () => {
  await rm(root, { recursive: true, force: true });
});

describe("npm @future-agi/omega-core Studio project deploy image generation", () => {
  it("generates a cached npm ci dependency image when running from a packaged CLI runtime", () => {
    const checked = checkDeployProject(root, undefined, { runtimeProvidesPublishedCore: false });
    expect(checked.stages.map((stage) => stage.id)).toEqual(["node"]);

    const ctx = localDockerImageContext({ projectPath: root, runtimeProvidesPublishedCore: false });
    expect(ctx.dependencies).not.toBeNull();
    expect(ctx.from).toBe(ctx.dependencies!.image);
    expect(ctx.dockerfile).toContain(`FROM ${ctx.dependencies!.image}`);
    expect(ctx.dockerfile).toContain("ADD project.tar.gz /srv/omega/app/");

    const depsDockerfile = ctx.dependencies!.files["Dockerfile"]!;
    expect(depsDockerfile).toContain("FROM omega-serve-runtime:local AS base");
    expect(depsDockerfile).toContain("FROM base AS node");
    expect(depsDockerfile).toContain("COPY stages/node/ ./");
    expect(depsDockerfile).toContain("RUN npm ci --omit=dev --no-audit --no-fund --loglevel=warn");
    expect(depsDockerfile).toContain("COPY --from=node /srv/omega/stage/node/node_modules /srv/omega/app/node_modules");
    expect(ctx.dependencies!.files["stages/node/package.json"]).toContain('"@future-agi/omega-core": "^1.0.0"');
    expect(ctx.dependencies!.files["stages/node/package-lock.json"]).toContain('"node_modules/@future-agi/omega-core"');
  });

  it("keeps the dependency image key deterministic across code-only edits and invalidates on dependency edits", async () => {
    const first = localDockerImageContext({ projectPath: root, runtimeProvidesPublishedCore: false });
    await writeFile(path.join(root, "agent.ts"), [
      'import { createOmega } from "@future-agi/omega-core";',
      'export const agent = createOmega({ id: "support", name: "Order Support v2", model: "echo", instructions: "Updated prompt." });',
      ""
    ].join("\n"));
    const afterCodeEdit = localDockerImageContext({ projectPath: root, runtimeProvidesPublishedCore: false });
    expect(afterCodeEdit.dependencies!.key).toBe(first.dependencies!.key);

    await writeFile(path.join(root, "package-lock.json"), `${JSON.stringify({
      name: "order-support",
      version: "1.0.0",
      lockfileVersion: 3,
      packages: {
        "": { name: "order-support", version: "1.0.0", dependencies: { "@future-agi/omega-core": "^1.0.0" } },
        "node_modules/@future-agi/omega-core": { version: "1.0.1" }
      }
    }, null, 2)}\n`);
    const afterDepEdit = localDockerImageContext({ projectPath: root, runtimeProvidesPublishedCore: false });
    expect(afterDepEdit.dependencies!.key).not.toBe(first.dependencies!.key);
  });

  it("falls back to npm install --omit=dev when a packaged CLI deploys a @future-agi/omega-core project without a lockfile", async () => {
    await rm(path.join(root, "package-lock.json"));
    const ctx = localDockerImageContext({ projectPath: root, runtimeProvidesPublishedCore: false });
    expect(ctx.dependencies).not.toBeNull();
    const depsDockerfile = ctx.dependencies!.files["Dockerfile"]!;
    expect(depsDockerfile).toContain("RUN npm install --omit=dev --no-audit --no-fund --loglevel=warn");
    expect(depsDockerfile).toContain("COPY --from=node /srv/omega/stage/node/node_modules /srv/omega/app/node_modules");
    expect(Object.keys(ctx.dependencies!.files).sort()).toEqual(["Dockerfile", "stages/node/package.json"]);
  });

  it("detects checkout vs packaged CLI runtime anchor accurately", async () => {
    expect(defaultRuntimeProvidesPublishedCore(import.meta.url)).toBe(true);
    const fakePkg = path.join(root, "installed-cli");
    await writeFile(path.join(root, "omega.mjs"), "// standalone bundle\n");
    expect(defaultRuntimeProvidesPublishedCore(pathToFileURL(path.join(root, "omega.mjs")))).toBe(false);
    expect(defaultRuntimeProvidesPublishedCore(pathToFileURL(path.join(fakePkg, "missing.mjs")))).toBe(false);
  });
});
