// A checkout-staged image has sibling dependencies outside the studio package, but its app is NOT runtime code.
import { mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { pathToFileURL } from "node:url";
import { afterEach, describe, expect, it, vi } from "vitest";
import { admitLocation } from "../boundary/policy.js";
import { resolveInstalledRuntime } from "./installed-runtime.js";

const roots: string[] = [];
const cliIdentity = { name: "@omega/cli", version: "0.1.0" };
const marker = { schemaVersion: 1, kind: "omega-runtime-image", source: "checkout", cli: cliIdentity };
afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllEnvs();
  for (const root of roots.splice(0)) rmSync(root, { recursive: true, force: true });
});
function write(file: string, text = "export {};\n"): void {
  mkdirSync(path.dirname(file), { recursive: true });
  writeFileSync(file, text);
}
function json(file: string, value: unknown): void { write(file, JSON.stringify(value)); }
function layout(flat = false) {
  const root = realpathSync(mkdtempSync(path.join(tmpdir(), "omega-staged-runtime-")));
  roots.push(root);
  const cli = path.join(root, "runtime");
  const dependencies = path.join(cli, "node_modules");
  const topStudio = path.join(dependencies, "@omega", "studio");
  const studio = flat ? topStudio : path.join(dependencies, ".pnpm", "@omega+studio@file+packages+studio_react@19.2.7", "node_modules", "@omega", "studio");
  const anchor = path.join(studio, "dist", "worker", "spawn.js");
  const entry = path.join(studio, "dist", "worker", "worker-main.js");
  const core = path.join(dependencies, ".pnpm", "@omega+core@file+packages+core", "node_modules", "@omega", "core", "dist", "studio-protocol", "adapterbridge.js");
  const sdk = path.join(dependencies, ".pnpm", "runtime-sdk@1.0.0", "node_modules", "runtime-sdk", "index.js");
  const project = path.join(cli, "app");
  const projectEntry = path.join(project, "dist", "index.js");
  const outside = path.join(root, "runtime-other", "index.js");
  const prefixSibling = path.join(cli, "node_modules-other", "index.js");
  const markerFile = path.join(cli, "omega-runtime-image.json");
  json(path.join(cli, "package.json"), cliIdentity);
  json(markerFile, marker);
  json(path.join(studio, "package.json"), { name: "@omega/studio", version: "0.1.0" });
  for (const file of [anchor, entry, core, sdk, projectEntry, outside, prefixSibling]) write(file);
  if (!flat) {
    mkdirSync(path.dirname(topStudio), { recursive: true });
    symlinkSync(path.relative(path.dirname(topStudio), studio), topStudio);
  }
  return { root, cli, dependencies, studio, topStudio, anchor, entry, core, sdk, project, projectEntry, outside, prefixSibling, markerFile };
}
type Layout = ReturnType<typeof layout>;
function resolve(f: Layout) { return resolveInstalledRuntime(pathToFileURL(f.anchor), f.entry); }
function denied(file: string, installedRuntimeRoot: string, projectRoot: string, phase: "bootstrap" | "cleanup" = "bootstrap"): void {
  expect(() => admitLocation(pathToFileURL(file).href, { installedRuntimeRoot, projectRoot }, phase)).toThrowError(expect.objectContaining({ code: "POLICY_DENIED" }));
}
function narrow(f: Layout): void {
  expect(resolve(f).installedRuntimeRoot).toBe(f.studio);
  denied(f.core, f.studio, f.project);
}

describe("installed runtime: marked checkout-staged dependency root", () => {
  it("selects only the canonical staged node_modules, never the CLI root containing app", () => {
    const f = layout();
    const runtime = resolve(f);
    expect(runtime.installedRuntimeRoot).toBe(realpathSync(f.dependencies));
    expect(runtime.installedRuntimeRoot).not.toBe(f.cli);
    expect(runtime.cliRealpath).toBe(realpathSync(f.anchor));
    expect(runtime.bootstrapRealpath).toBe(realpathSync(f.entry));
    expect(runtime.runtimeProfileId).toBe("workspace-build");
  });

  it("admits real sibling core and SDK files at bootstrap and cleanup that the old package root denies", () => {
    const f = layout();
    const installedRuntimeRoot = resolve(f).installedRuntimeRoot;
    for (const file of [f.core, f.sdk]) {
      denied(file, f.studio, f.project);
      for (const phase of ["bootstrap", "cleanup"] as const) {
        expect(admitLocation(pathToFileURL(file).href, { installedRuntimeRoot, projectRoot: f.project }, phase))
          .toMatchObject({ kind: "file", canonicalFinalPath: realpathSync(file), rootKind: "installed-runtime" });
      }
    }
  });

  it("keeps app, prefix siblings, external files and dependency symlink escapes denied before project activation", () => {
    const f = layout();
    const projectLink = path.join(f.dependencies, "project-escape.js");
    const externalLink = path.join(f.dependencies, "external-escape.js");
    symlinkSync(f.projectEntry, projectLink);
    symlinkSync(f.outside, externalLink);
    const installedRuntimeRoot = resolve(f).installedRuntimeRoot;
    for (const file of [f.projectEntry, f.prefixSibling, f.outside, projectLink, externalLink]) {
      for (const phase of ["bootstrap", "cleanup"] as const) denied(file, installedRuntimeRoot, f.project, phase);
    }
    expect(admitLocation(pathToFileURL(f.projectEntry).href, { installedRuntimeRoot, projectRoot: f.project }, "project"))
      .toMatchObject({ rootKind: "project" });
  });

  it("uses the launcher's realpath through a project symlink, not cwd, environment or project lookalikes", () => {
    const f = layout();
    json(path.join(f.project, "package.json"), cliIdentity);
    json(path.join(f.project, "omega-runtime-image.json"), marker);
    const link = path.join(f.project, "launch.js");
    symlinkSync(f.anchor, link);
    vi.spyOn(process, "cwd").mockReturnValue(f.project);
    vi.stubEnv("NODE_PATH", path.join(f.project, "node_modules"));
    vi.stubEnv("OMEGA_RUNTIME_ROOT", f.project);
    expect(resolveInstalledRuntime(pathToFileURL(link), f.entry).installedRuntimeRoot).toBe(f.dependencies);
  });

  it("keeps unmarked pnpm and npm installations at their existing narrow package root", () => {
    for (const flat of [false, true]) {
      const f = layout(flat);
      rmSync(f.markerFile);
      narrow(f);
    }
  });

  it.each([
    ["malformed JSON", "{"],
    ["wrong schema", JSON.stringify({ ...marker, schemaVersion: 2 })],
    ["wrong kind", JSON.stringify({ ...marker, kind: "project" })],
    ["wrong source", JSON.stringify({ ...marker, source: "package" })],
    ["wrong CLI name", JSON.stringify({ ...marker, cli: { ...cliIdentity, name: "other-cli" } })],
    ["mismatched CLI version", JSON.stringify({ ...marker, cli: { ...cliIdentity, version: "9.9.9" } })],
    ["null marker", "null"],
  ])("does not expand the root for %s", (_label, text) => {
    const f = layout();
    write(f.markerFile, text);
    narrow(f);
  });

  it("requires the actual studio identity and a valid matching CLI manifest identity", () => {
    for (const invalid of ["studio-name", "cli-name", "cli-version", "missing-version"] as const) {
      const f = layout();
      if (invalid === "studio-name") json(path.join(f.studio, "package.json"), { name: "project-studio" });
      if (invalid === "cli-name") json(path.join(f.cli, "package.json"), { ...cliIdentity, name: "project-cli" });
      if (invalid === "cli-version") {
        json(path.join(f.cli, "package.json"), { ...cliIdentity, version: "invalid" });
        json(f.markerFile, { ...marker, cli: { ...cliIdentity, version: "invalid" } });
      }
      if (invalid === "missing-version") {
        json(path.join(f.cli, "package.json"), { name: "@omega/cli" });
        json(f.markerFile, { ...marker, cli: { name: "@omega/cli" } });
      }
      narrow(f);
    }
  });

  it("does not trust markers or identity manifests supplied through escaping symlinks", () => {
    for (const kind of ["marker", "cli-manifest", "studio-manifest"] as const) {
      const f = layout();
      const file = kind === "marker" ? f.markerFile : path.join(kind === "cli-manifest" ? f.cli : f.studio, "package.json");
      const external = path.join(f.root, `${kind}.json`);
      json(external, kind === "marker" ? marker : kind === "cli-manifest" ? cliIdentity : { name: "@omega/studio" });
      rmSync(file);
      symlinkSync(external, file);
      narrow(f);
    }
  });

  it("requires the top studio link to resolve to this exact studio package", () => {
    for (const target of ["missing", "different-inside", "outside"] as const) {
      const f = layout();
      rmSync(f.topStudio);
      if (target !== "missing") {
        const other = path.join(target === "outside" ? f.root : f.dependencies, "other-studio");
        json(path.join(other, "package.json"), { name: "@omega/studio" });
        symlinkSync(other, f.topStudio);
      }
      narrow(f);
    }
  });

  it("does not admit a node_modules link whose canonical dependency directory escapes the marked CLI", () => {
    const f = layout();
    const fakeCli = path.join(f.root, "fake-cli");
    json(path.join(fakeCli, "package.json"), cliIdentity);
    json(path.join(fakeCli, "omega-runtime-image.json"), marker);
    symlinkSync(f.dependencies, path.join(fakeCli, "node_modules"));
    rmSync(f.markerFile);
    const anchor = path.join(fakeCli, "node_modules", "@omega", "studio", "dist", "worker", "spawn.js");
    expect(resolveInstalledRuntime(pathToFileURL(anchor), f.entry).installedRuntimeRoot).toBe(f.studio);
    denied(f.core, f.studio, f.project);
  });

  it("ignores a project marker and top studio link that are not ancestors of the real launching module", () => {
    const f = layout();
    rmSync(f.markerFile);
    json(path.join(f.project, "package.json"), cliIdentity);
    json(path.join(f.project, "omega-runtime-image.json"), marker);
    const projectLink = path.join(f.project, "node_modules", "@omega", "studio");
    mkdirSync(path.dirname(projectLink), { recursive: true });
    symlinkSync(f.studio, projectLink);
    narrow(f);
  });

  it("preserves the installed-bundle package root even beside a valid staged marker", () => {
    const f = layout();
    const anchor = path.join(f.cli, "dist", "omega.mjs");
    const entry = path.join(f.cli, "dist", "studio-worker.mjs");
    write(anchor);
    write(entry);
    expect(resolveInstalledRuntime(pathToFileURL(anchor), entry)).toMatchObject({ installedRuntimeRoot: f.cli, runtimeProfileId: "installed-bundle" });
  });

  it("preserves the existing workspace root", () => {
    const f = layout();
    const workspace = path.join(f.root, "workspace");
    const studio = path.join(workspace, "packages", "studio");
    const anchor = path.join(studio, "dist", "worker", "spawn.js");
    const entry = path.join(studio, "dist", "worker", "worker-main.js");
    write(path.join(workspace, "pnpm-workspace.yaml"), "packages:\n  - packages/*\n");
    json(path.join(studio, "package.json"), { name: "@omega/studio" });
    write(anchor);
    write(entry);
    expect(resolveInstalledRuntime(pathToFileURL(anchor), entry).installedRuntimeRoot).toBe(workspace);
  });

  it("still refuses an entry symlink that escapes the studio package even into the runtime dependency tree", () => {
    const f = layout();
    rmSync(f.entry);
    symlinkSync(f.core, f.entry);
    expect(() => resolve(f)).toThrowError(expect.objectContaining({ code: "INSTALLED_RUNTIME_LOCATION_REFUSED" }));
  });
});
