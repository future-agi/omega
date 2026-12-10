// Allowlisted build options use the existing build path and a scripted Docker, never a shell.
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, realpath, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp } from "./deploy-command.js";
import { imageUsage } from "./deploy-build.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";
import { renderPublicHelp } from "./help-public.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  spawnDocker: vi.fn()
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const DEPS = fileURLToPath(new URL("../../agent-server/src/deploy/deps/fixtures/", import.meta.url));
const TAG = "registry.example.com/team/agent:1.0";
const FLAGS = ["--platform", "--push", "--build-arg", "--cache-from"];
const OK: server.DockerResult = { code: 0, stdout: "", stderr: "" };
interface FakeImage { readonly id: string; readonly labels: Readonly<Record<string, string>> }
let root: string;
let project: string;
let calls: string[][];
let images: Map<string, FakeImage>;

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
const builds = () => calls.filter((args) => args[0] === "build");
const tagOf = (args: readonly string[]) => args[args.indexOf("--tag") + 1]!;
// New arguments follow the pre-existing command, including its positional build context.
function originalBuildArgs(args: readonly string[]): readonly string[] {
  const at = args.findIndex((arg) => FLAGS.includes(arg));
  return at < 0 ? args : args.slice(0, at);
}
function scriptedDocker(): server.DockerRunner {
  return async (args) => {
    calls.push([...args]);
    if (args[0] === "build") {
      const directory = originalBuildArgs(args).at(-1)!;
      const dockerfile = readFileSync(path.join(directory, "Dockerfile"), "utf8");
      const labels: Record<string, string> = {};
      for (const match of dockerfile.matchAll(/([a-z0-9.-]+)="([^"]*)"/g)) labels[match[1]!] = match[2]!;
      images.set(tagOf(args), { id: "sha256:built", labels });
    } else if (args[0] === "image" && args[1] === "inspect") {
      const image = images.get(args.at(-1)!);
      if (image === undefined) return { code: 1, stdout: "[]\n", stderr: "No such image\n" };
      const at = args.indexOf("--format");
      if (at < 0) return { ...OK, stdout: `${JSON.stringify([{ Id: image.id, Config: { Labels: image.labels, Env: ["NODE_VERSION=22.23.3"] } }])}\n` };
      return { ...OK, stdout: `${args[at + 1] === "{{.Id}}" ? image.id : image.labels[server.DEPENDENCY_KEY_LABEL] ?? ""}\n` };
    }
    return OK;
  };
}
beforeEach(async () => {
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-build-options-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  calls = [];
  images = new Map([[server.DEFAULT_RUNTIME_IMAGE, {
    id: "sha256:runtime", labels: { [server.RUNTIME_IMAGE_LABEL]: "serve", [server.RUNTIME_CONTRACT_LABEL]: server.RUNTIME_CONTRACT }
  }]]);
  vi.mocked(server.spawnDocker).mockReturnValue(scriptedDocker());
});
afterEach(async () => { vi.clearAllMocks(); await rm(root, { recursive: true, force: true }); });

function expectForwarded(extra: readonly string[], tag: string = TAG): void {
  expect(builds()).toHaveLength(1);
  const args = builds()[0]!;
  const context = originalBuildArgs(args).at(-1)!;
  expect(args).toEqual([...server.projectBuildArgs(tag, context), ...extra]);
}

describe("omega deploy build Docker option allowlist", () => {
  it.each([
    ["--platform", "linux/amd64,linux/arm64"],
    ["--push"],
    ["--build-arg", "MODE=hello world; $(not-a-command)"],
    ["--cache-from", "registry.example.com/team/cache:latest"]
  ])("forwards %s after the original argv without splitting values", async (...extra) => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, ...extra], c.io)).toBe(0);
    expect(c.err).toEqual([]);
    expectForwarded(extra);
  });

  it("preserves mixed option order and repeated build-arg/cache-from values", async () => {
    const extra = ["--cache-from", "cache:first", "--build-arg", "MODE=one", "--platform", "linux/amd64", "--build-arg", "MODE=two=three", "--push", "--cache-from", "cache:second"];
    expect(await deployCommand(["build", "--tag", TAG, project, ...extra], capture().io)).toBe(0);
    expectForwarded(extra);
  });

  it("normalizes inline values to separate argv elements and permits empty build-arg values", async () => {
    expect(await deployCommand(["build", "--tag", TAG, project, "--platform=linux/amd64", "--build-arg=_MODE=", "--cache-from=cache:one"], capture().io)).toBe(0);
    expectForwarded(["--platform", "linux/amd64", "--build-arg", "_MODE=", "--cache-from", "cache:one"]);
  });

  it("accepts --push with an unqualified tag", async () => {
    expect(await deployCommand(["build", "--tag", "agent:1.0", project, "--push"], capture().io)).toBe(0);
    expectForwarded(["--push"], "agent:1.0");
  });

  it.each(["MODE", "=value", "9MODE=value", "BAD-NAME=value", "BAD.NAME=value", "BAD NAME=value", "É=value"])("refuses invalid --build-arg %s before Docker", async (value) => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, "--build-arg", value], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain("--build-arg requires NAME=VALUE");
    expect(c.out).toEqual([]);
    expect(calls).toEqual([]);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it.each(["--platform", "--build-arg", "--cache-from"])("requires a value for %s before Docker", async (flag) => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, flag], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain(`${flag} requires a value`);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it.each([
    [["--platform", "linux/amd64", "--platform", "linux/arm64"], "--platform is given more than once"],
    [["--push=yes"], "--push takes no value"],
    [["--pull"], 'omega deploy build does not take "--pull"'],
    [["--output", "type=local"], 'omega deploy build does not take "--output"']
  ] as const)("still refuses malformed or unknown options %j", async (extra, message) => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, ...extra], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain(message);
    expect(calls).toEqual([]);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it.each(FLAGS)("does not admit %s to dockerfile", async (flag) => {
    const c = capture();
    expect(await deployCommand(["dockerfile", project, flag], c.io)).toBe(1);
    expect(c.err.join("\n")).toContain(`omega deploy dockerfile does not take ${JSON.stringify(flag)}`);
    expect(calls).toEqual([]);
  });

  it("leaves no-option argv and JSON bytes unchanged", async () => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, "--json"], c.io)).toBe(0);
    expectForwarded([]);
    const printed = JSON.parse(c.out[0]!) as { bundleDigest: string };
    expect(c.out).toEqual([JSON.stringify({ tag: TAG, imageId: "sha256:built", bundleDigest: printed.bundleDigest }, null, 2)]);
    expect(c.err).toEqual([]);
  });

  it("JSON reports only option flags, never values", async () => {
    const extra = ["--build-arg", "MODE=private build value", "--platform", "linux/amd64", "--cache-from", "cache:private", "--build-arg", "OTHER=second private value", "--push"];
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, ...extra, "--json"], c.io)).toBe(0);
    expectForwarded(extra);
    expect(c.out).toHaveLength(1);
    expect(JSON.parse(c.out[0]!).forwarded).toEqual(["--build-arg", "--platform", "--cache-from", "--build-arg", "--push"]);
    for (const value of ["private build value", "second private value", "linux/amd64", "cache:private"]) expect(c.out[0]).not.toContain(value);
    expect(c.err).toEqual([]);
  });

  it("forwards only to the requested project image, not dependency images", async () => {
    await cp(path.join(DEPS, "package.fixture.json"), path.join(project, "package.json"));
    await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(project, "package-lock.json"));
    const extra = ["--platform", "linux/amd64", "--build-arg", "MODE=production", "--push", "--cache-from", "cache:one"];
    expect(await deployCommand(["build", "--tag", TAG, project, ...extra], capture().io)).toBe(0);
    expect(builds()).toHaveLength(2);
    const [dependencies, image] = builds();
    for (const flag of FLAGS) expect(dependencies).not.toContain(flag);
    expect(image).toEqual([...server.projectBuildArgs(TAG, originalBuildArgs(image!).at(-1)!), ...extra]);
    expect(calls.some((args) => ["run", "create", "start", "exec", "volume"].includes(args[0] ?? ""))).toBe(false);
    expect(existsSync(path.join(project, ".omega", "deploy", "local", "serve-fixture", "deployment.json"))).toBe(false);
  });

  it("documents each option, the history warning, and the names-only JSON field", () => {
    const help = deployHelp();
    for (const flag of FLAGS) {
      expect(help).toContain(flag);
      expect(imageUsage("build")).toContain(flag);
      expect(OPTION_SOURCES.some((entry) => entry.options.includes(flag) && entry.families?.includes("deploy"))).toBe(true);
    }
    expect(help).toMatch(/build args.*stored in image history/i);
    expect(help).toMatch(/never pass secrets/i);
    expect(help).toContain("forwarded");
    expect(help).toContain("repeatable");
  });

  it("keeps the options in cli-main's build reference and its public projection", () => {
    const source = readFileSync(new URL("./cli-main.ts", import.meta.url), "utf8");
    const line = source.split("\n").find((text) => text.trimStart().startsWith("omega deploy build --tag <ref>"));
    expect(line).toBeDefined();
    for (const text of [line!, renderPublicHelp(line!)]) for (const flag of FLAGS) expect(text).toContain(flag);
  });
});
