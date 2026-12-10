// Per-run build.install / build.command overrides (omega deploy --install-command / --build-command): they replace the
// project's omega.studio.json values for one run, follow the same exec-argv rules, and are never written back.
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { parseBuildOverrides } from "./build-config.js";
import { bundleProject } from "./bundle.js";
import { localDockerImageContext } from "./image-build.js";
import { checkDeployProject, DeployProjectError } from "./project-check.js";
import { readTar } from "./tar.js";
import { gunzipSync } from "node:zlib";

const FIXTURE = fileURLToPath(new URL("../../fixtures/serve-fixture", import.meta.url));
const DEPS = fileURLToPath(new URL("./deps/fixtures/", import.meta.url));
let root: string;
let project: string;

beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-build-overrides-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  await cp(path.join(DEPS, "package.fixture.json"), path.join(project, "package.json"));
  await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(project, "package-lock.json"));
});
afterEach(async () => { await rm(root, { recursive: true, force: true }); });

async function setBuild(build: unknown): Promise<void> {
  const file = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...manifest, build }, null, 2));
}

describe("parseBuildOverrides", () => {
  it("accepts install and command argv and names nothing else", () => {
    expect(parseBuildOverrides({ install: ["pnpm", "install"], command: ["pnpm", "run", "build"] }))
      .toEqual({ overrides: { install: ["pnpm", "install"], command: ["pnpm", "run", "build"] }, problems: [] });
    expect(parseBuildOverrides({})).toEqual({ overrides: {}, problems: [] });
  });

  it.each([
    { label: "an empty list", value: { command: [] }, problem: "--build-command has 0 items; it must have 1 to 64." },
    { label: "an option as the executable", value: { install: ["--version"] }, problem: '--install-command[0] may not start with "-".' },
    { label: "a newline", value: { command: ["npm", "a\nb"] }, problem: "--build-command[1] must be 1 to 4096 characters without NUL or newlines." }
  ])("refuses $label with the config's rules, naming the flag", ({ value, problem }) => {
    expect(parseBuildOverrides(value).problems).toEqual([problem]);
  });

  it("refuses a secret-shaped argument", () => {
    const problems = parseBuildOverrides({ command: ["npm", `--key=sk-${"a".repeat(24)}`] }).problems;
    expect(problems).toHaveLength(1);
    expect(problems[0]).toContain("--build-command[1]");
  });
});

describe("checkDeployProject with build overrides", () => {
  it("uses the config's build.install and build.command when no override is given", async () => {
    await setBuild({ install: ["npm", "ci", "--ignore-scripts"], command: ["npm", "run", "compile"] });
    const checked = checkDeployProject(project);
    expect(checked.build.install).toEqual(["npm", "ci", "--ignore-scripts"]);
    expect(checked.build.command).toEqual(["npm", "run", "compile"]);
  });

  it("replaces the config's values for the run and keeps the rest of the build config", async () => {
    await setBuild({ systemPackages: ["jq"], install: ["npm", "ci"], command: ["npm", "run", "compile"] });
    const checked = checkDeployProject(project, { install: ["npm", "install", "--prefer-offline"], command: ["npm", "run", "bundle"] });
    expect(checked.build.install).toEqual(["npm", "install", "--prefer-offline"]);
    expect(checked.build.command).toEqual(["npm", "run", "bundle"]);
    expect(checked.build.systemPackages).toEqual(["jq"]);
    // The system stage (build.systemPackages) has no builder; the node stage's builder runs the override, exec form.
    expect(checked.stages.flatMap((stage) => stage.builder ?? []).join("\n")).toContain('RUN ["npm","install","--prefer-offline"]');
    expect(checked.stages.map((stage) => stage.summary).join("\n")).toContain("custom install command");
  });

  it("overrides one field and leaves the other as configured, and works with no build key at all", async () => {
    await setBuild({ command: ["npm", "run", "compile"] });
    const one = checkDeployProject(project, { install: ["npm", "ci", "--foo"] });
    expect(one.build.command).toEqual(["npm", "run", "compile"]);
    expect(one.build.install).toEqual(["npm", "ci", "--foo"]);
    await setBuild(undefined);
    expect(checkDeployProject(project, { command: ["make"] }).build.command).toEqual(["make"]);
  });

  it("changes the dependency stage key when the install command is overridden", () => {
    const plain = checkDeployProject(project).stages[0]!.key;
    const overridden = checkDeployProject(project, { install: ["npm", "ci", "--foo"] }).stages[0]!.key;
    expect(overridden).not.toBe(plain);
  });

  it("refuses an invalid override before anything is planned, and never writes the config", async () => {
    const before = await readFile(path.join(project, "omega.studio.json"), "utf8");
    expect(() => checkDeployProject(project, { command: ["--bad"] })).toThrow(DeployProjectError);
    expect(await readFile(path.join(project, "omega.studio.json"), "utf8")).toBe(before);
  });
});

describe("image build context with build overrides", () => {
  it("puts the overrides in the Dockerfile and the dependency image's Dockerfile", () => {
    const context = localDockerImageContext({ projectPath: project, buildOverrides: { install: ["npm", "ci", "--foo"], command: ["npm", "run", "bundle"] } });
    expect(context.dockerfile).toContain('RUN ["npm","run","bundle"]');
    const deps = Object.values(context.dependencies!.files).join("\n");
    expect(deps).toContain('RUN ["npm","ci","--foo"]');
  });
});

describe("bundleProject with build overrides (control plane)", () => {
  function manifestOf(archive: Buffer): { build?: Record<string, unknown> } {
    const file = readTar(gunzipSync(archive)).find((item) => item.path === "omega.studio.json")!;
    return JSON.parse(Buffer.from(file.data).toString("utf8")) as { build?: Record<string, unknown> };
  }

  it("carries the overridden build.install and build.command in the bundled manifest only", async () => {
    await setBuild({ systemPackages: ["jq"], install: ["npm", "ci"] });
    const before = await readFile(path.join(project, "omega.studio.json"), "utf8");
    const bundle = bundleProject(project, { buildOverrides: { install: ["npm", "install"], command: ["npm", "run", "bundle"] } });
    expect(manifestOf(bundle.archive).build).toEqual({ systemPackages: ["jq"], install: ["npm", "install"], command: ["npm", "run", "bundle"] });
    expect(await readFile(path.join(project, "omega.studio.json"), "utf8")).toBe(before);
  });

  it("is byte-identical to the plain bundle when no override is given", () => {
    expect(bundleProject(project, {}).sha256).toBe(bundleProject(project).sha256);
  });

  it("refuses an override when the project has no omega.studio.json to carry it", async () => {
    await rm(path.join(project, "omega.studio.json"));
    await writeFile(path.join(project, "omega.workflow.json"), JSON.stringify({ name: "x", entries: [] }));
    expect(() => bundleProject(project, { buildOverrides: { command: ["make"] } })).toThrow(/omega\.studio\.json/);
  });
});
