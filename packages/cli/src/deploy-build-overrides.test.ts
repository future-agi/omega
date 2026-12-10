// --install-command / --build-command on omega deploy, deploy build and deploy dockerfile: per-run overrides of the
// project's build.install and build.command, parsed as exec-form argv (no shell), validated before any build, and never
// echoed in JSON. No real Docker: the runner is scripted.
import { existsSync, readFileSync } from "node:fs";
import { cp, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import * as server from "@omega/agent-server";
import { deployCommand, deployHelp, localDockerOptions, parseDeployArgs } from "./deploy-command.js";
import { imageUsage, parseImageArgs } from "./deploy-build.js";
import { DeployBuildOverrideUsageError, parseBuildCommand } from "./deploy-build-overrides.js";
import { OPTION_SOURCES } from "./help-option-sources-data.js";

vi.mock("@omega/agent-server", async (original) => ({
  ...await original<typeof import("@omega/agent-server")>(),
  spawnDocker: vi.fn(),
  bundleProject: vi.fn()
}));

const FIXTURE = fileURLToPath(new URL("../../agent-server/fixtures/serve-fixture", import.meta.url));
const DEPS = fileURLToPath(new URL("../../agent-server/src/deploy/deps/fixtures/", import.meta.url));
const TAG = "registry.example.com/team/agent:1.0";
const OK: server.DockerResult = { code: 0, stdout: "", stderr: "" };
interface FakeImage { readonly id: string; readonly labels: Readonly<Record<string, string>> }
let root: string;
let project: string;
let calls: string[][];
let dockerfiles: string[];
let images: Map<string, FakeImage>;

function capture() {
  const out: string[] = [], err: string[] = [];
  return { out, err, io: { print: (line: string) => { out.push(line); }, printError: (line: string) => { err.push(line); }, env: {} } };
}
function scriptedDocker(): server.DockerRunner {
  return async (args) => {
    calls.push([...args]);
    if (args[0] === "build") {
      const dockerfile = readFileSync(path.join(args.at(-1)!, "Dockerfile"), "utf8");
      dockerfiles.push(dockerfile);
      const labels: Record<string, string> = {};
      for (const match of dockerfile.matchAll(/([a-z0-9.-]+)="([^"]*)"/g)) labels[match[1]!] = match[2]!;
      images.set(args[args.indexOf("--tag") + 1]!, { id: "sha256:built", labels });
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
  root = await realpath(await mkdtemp(path.join(tmpdir(), "omega-build-overrides-cli-")));
  project = path.join(root, "project");
  await cp(FIXTURE, project, { recursive: true });
  await cp(path.join(DEPS, "package.fixture.json"), path.join(project, "package.json"));
  await cp(path.join(DEPS, "npm-lock.fixture.json"), path.join(project, "package-lock.json"));
  calls = []; dockerfiles = [];
  images = new Map([[server.DEFAULT_RUNTIME_IMAGE, {
    id: "sha256:runtime", labels: { [server.RUNTIME_IMAGE_LABEL]: "serve", [server.RUNTIME_CONTRACT_LABEL]: server.RUNTIME_CONTRACT }
  }]]);
  vi.mocked(server.spawnDocker).mockReturnValue(scriptedDocker());
});
afterEach(async () => { vi.clearAllMocks(); await rm(root, { recursive: true, force: true }); });

async function setBuild(build: unknown): Promise<void> {
  const file = path.join(project, "omega.studio.json");
  const manifest = JSON.parse(await readFile(file, "utf8")) as Record<string, unknown>;
  await writeFile(file, JSON.stringify({ ...manifest, build }, null, 2));
}

describe("parseBuildCommand", () => {
  it.each([
    ["pnpm install --frozen-lockfile", ["pnpm", "install", "--frozen-lockfile"]],
    ["  npm   run  build ", ["npm", "run", "build"]],
    ['npm run "my script" \'a b\'', ["npm", "run", "my script", "a b"]],
    ['["npm","run","build all"]', ["npm", "run", "build all"]],
    ["echo $HOME && ls", ["echo", "$HOME", "&&", "ls"]]
  ])("reads %j as exec argv with no shell", (text, argv) => {
    expect(parseBuildCommand("--build-command", text)).toEqual(argv);
  });

  it.each(["", "   ", '"unterminated', "'x", "[1,2]", "[]", "--version run", `npm --key=sk-${"a".repeat(24)}`, "a\nb"])(
    "refuses %j as a usage error naming the flag", (text) => {
      let thrown: unknown;
      try { parseBuildCommand("--install-command", text); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(DeployBuildOverrideUsageError);
      expect((thrown as Error).message).toContain("--install-command");
      expect((thrown as Error).message).not.toContain("sk-aaaa");
    });
});

describe("flag parsing", () => {
  it("build and dockerfile read both flags (inline or separate), once each", () => {
    for (const verb of ["build", "dockerfile"] as const) {
      const parsed = parseImageArgs(verb, [...(verb === "build" ? ["--tag", TAG] : []), "--install-command", "pnpm i", "--build-command=pnpm run build"], root);
      expect(parsed.buildOverrides).toEqual({ install: ["pnpm", "i"], command: ["pnpm", "run", "build"] });
    }
    expect(parseImageArgs("dockerfile", [], root)).not.toHaveProperty("buildOverrides");
    expect(() => parseImageArgs("dockerfile", ["--build-command", "a", "--build-command", "b"], root)).toThrow(/given more than once/);
  });

  it("build names both flags, never values, in forwarded", () => {
    const parsed = parseImageArgs("build", ["--tag", TAG, "--build-command", "x", "--platform", "linux/amd64", "--install-command", "y"], root);
    expect(parsed.forwarded).toEqual(["--build-command", "--platform", "--install-command"]);
    expect(JSON.stringify(parsed.forwarded)).not.toMatch(/"x"|"y"/);
  });

  it("omega deploy reads both flags into DeployArgs for --local-docker and --control-plane, and localDockerOptions forwards them", () => {
    const local = parseDeployArgs(["--local-docker", "--project", project, "--install-command", "pnpm i", "--build-command", "pnpm build"], root);
    expect(local.buildOverrides).toEqual({ install: ["pnpm", "i"], command: ["pnpm", "build"] });
    const options = localDockerOptions(local, { projectPath: project, name: "x" });
    expect(options.buildOverrides).toEqual({ install: ["pnpm", "i"], command: ["pnpm", "build"] });
    const plain = parseDeployArgs(["--local-docker", "--project", project], root);
    expect(plain).not.toHaveProperty("buildOverrides");
    expect(localDockerOptions(plain, { projectPath: project, name: "x" })).not.toHaveProperty("buildOverrides");
    const tokenFile = path.join(root, "token");
    const remote = parseDeployArgs(["--control-plane", "https://cp.example.com", "--token-file", tokenFile, "--project", project, "--build-command", "make"], root);
    expect(remote.buildOverrides).toEqual({ command: ["make"] });
  });

  it.each([["status"], ["teardown"], ["bundle"], ["logs"]])("omega deploy %s refuses the flags as a usage error", (action) => {
    for (const flag of ["--build-command", "--install-command"]) {
      let thrown: unknown;
      try { parseDeployArgs([action, "--local-docker", "--out", path.join(root, "b.tgz"), flag, "make"], root); } catch (error) { thrown = error; }
      expect(thrown).toBeInstanceOf(DeployBuildOverrideUsageError);
      expect((thrown as Error).message).toContain(flag);
    }
  });

  it("omega deploy status with an override exits 2 through deployCommand", async () => {
    const c = capture();
    expect(await deployCommand(["status", "--local-docker", "--project", project, "--install-command", "npm ci"], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain("--install-command is for omega deploy");
    expect(calls).toEqual([]);
  });

  it("omega deploy refuses them with --image-uri as a usage error", () => {
    const uri = `registry.example.com/x@sha256:${"a".repeat(64)}`;
    for (const flag of ["--build-command", "--install-command"]) {
      expect(() => parseDeployArgs(["--local-docker", "--image-uri", uri, "--name", "x", flag, "make"], root)).toThrow(DeployBuildOverrideUsageError);
    }
  });

  it("omega deploy --image-uri with an override exits 2 before any Docker call", async () => {
    const uri = `registry.example.com/x@sha256:${"a".repeat(64)}`;
    const c = capture();
    expect(await deployCommand(["--local-docker", "--image-uri", uri, "--name", "x", "--project", project, "--build-command", "make"], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain("--image-uri");
    expect(calls).toEqual([]);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });

  it.each<[string, readonly string[]]>([
    ["deploy, last", ["--local-docker", "--project", "<project>", "--build-command"]],
    ["deploy, before an option", ["--local-docker", "--project", "<project>", "--install-command", "--json"]],
    ["build, last", ["build", "--tag", TAG, "<project>", "--install-command"]],
    ["build, before an option", ["build", "<project>", "--build-command", "--tag", TAG]],
    ["dockerfile, last", ["dockerfile", "--stdout", "<project>", "--build-command"]],
    ["dockerfile, before an option", ["dockerfile", "<project>", "--install-command", "--stdout"]]
  ])("a missing value (%s) is a usage error: exit 2 before any Docker call", async (_label, args) => {
    const c = capture();
    expect(await deployCommand(args.map((arg) => arg === "<project>" ? project : arg), c.io)).toBe(2);
    expect(c.err.join("\n")).toMatch(/--(install|build)-command requires a value/);
    expect(calls).toEqual([]);
  });
});

describe("omega deploy dockerfile", () => {
  it("--stdout puts the override build command in the Dockerfile; the config value when the flag is absent", async () => {
    await setBuild({ command: ["npm", "run", "configured"] });
    const plain = capture();
    expect(await deployCommand(["dockerfile", "--stdout", project], plain.io)).toBe(0);
    expect(plain.out.join("\n")).toContain('RUN ["npm","run","configured"]');
    const over = capture();
    expect(await deployCommand(["dockerfile", "--stdout", project, "--build-command", "npm run override"], over.io)).toBe(0);
    expect(over.out.join("\n")).toContain('RUN ["npm","run","override"]');
    expect(over.out.join("\n")).not.toContain("configured");
  });

  it("--out writes the dependency image's Dockerfile with the install override and leaves omega.studio.json alone", async () => {
    await setBuild({ install: ["npm", "ci"] });
    const before = await readFile(path.join(project, "omega.studio.json"), "utf8");
    const out = path.join(root, "out");
    expect(await deployCommand(["dockerfile", project, "--out", out, "--install-command", "npm ci --foo"], capture().io)).toBe(0);
    expect(await readFile(path.join(out, "dependencies", "Dockerfile"), "utf8")).toContain('RUN ["npm","ci","--foo"]');
    expect(await readFile(path.join(project, "omega.studio.json"), "utf8")).toBe(before);
  });

  it.each([["--install-command", " "], ["--build-command", '"open'], ["--build-command", `x --t=sk-${"b".repeat(24)}`]])("%s %j exits 2 and writes nothing", async (flag, value) => {
    const out = path.join(root, "never");
    const c = capture();
    expect(await deployCommand(["dockerfile", project, "--out", out, flag, value], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain(flag);
    expect(c.err.join("\n")).not.toContain("sk-bbbb");
    expect(existsSync(out)).toBe(false);
  });
});

describe("a repeated override flag", () => {
  it.each([["build", ["--tag", TAG]], ["dockerfile", ["--stdout"]]] as const)("omega deploy %s exits 2 before any Docker call", async (verb, extra) => {
    const c = capture();
    expect(await deployCommand([verb, project, ...extra, "--build-command", "a", "--build-command", "b"], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain("--build-command is given more than once");
    expect(calls).toEqual([]);
  });
});

describe("omega deploy build", () => {
  it("builds the project image with the build override and the dependency image with the install override", async () => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, "--install-command", "npm ci --foo", "--build-command", "npm run bundle", "--json"], c.io)).toBe(0);
    expect(c.err).toEqual([]);
    expect(dockerfiles.some((text) => text.includes('RUN ["npm","run","bundle"]'))).toBe(true);
    expect(dockerfiles.some((text) => text.includes('RUN ["npm","ci","--foo"]'))).toBe(true);
    // JSON names the flags, never the values.
    const json = JSON.parse(c.out.join("\n")) as { forwarded?: string[] };
    expect(json.forwarded).toEqual(["--install-command", "--build-command"]);
    const text = c.out.join("\n");
    for (const value of ["npm run bundle", "run bundle", "--foo", "npm ci"]) expect(text).not.toContain(value);
  });

  it("uses the config's values when the flags are absent, and --json has no forwarded", async () => {
    await setBuild({ command: ["npm", "run", "configured"] });
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, "--json"], c.io)).toBe(0);
    expect(dockerfiles.some((text) => text.includes('RUN ["npm","run","configured"]'))).toBe(true);
    expect(JSON.parse(c.out.join("\n"))).not.toHaveProperty("forwarded");
  });

  it.each([["--install-command", ""], ["--build-command", "'open"], ["--build-command", "[]"]])("%s %j exits 2 before any Docker call", async (flag, value) => {
    const c = capture();
    expect(await deployCommand(["build", "--tag", TAG, project, flag, value], c.io)).toBe(2);
    expect(c.err.join("\n")).toContain(flag);
    expect(calls).toEqual([]);
    expect(server.spawnDocker).not.toHaveBeenCalled();
  });
});

describe("omega deploy --control-plane", () => {
  it("bundles with the overrides and exits 2 on an invalid one before bundling", async () => {
    const tokenFile = path.join(root, "token");
    await writeFile(tokenFile, "tok-12345678901234567890\n", { mode: 0o600 });
    const limits: unknown[] = [];
    vi.mocked(server.bundleProject).mockImplementation(((_root: string, given?: unknown) => { limits.push(given); throw new Error("stop here"); }) as never);
    const args = ["--control-plane", "https://cp.example.com", "--token-file", tokenFile, "--project", project];
    expect(await deployCommand([...args, "--build-command", "npm run bundle", "--install-command", "npm i"], capture().io)).toBe(1);
    expect(limits).toEqual([expect.objectContaining({ buildOverrides: { install: ["npm", "i"], command: ["npm", "run", "bundle"] } })]);
    limits.length = 0;
    const bad = capture();
    expect(await deployCommand([...args, "--build-command", '"open'], bad.io)).toBe(2);
    expect(limits).toEqual([]);
  });

  it("refuses the flags with exit 2 before bundling when the project has no omega.studio.json to carry them", async () => {
    await rm(path.join(project, "omega.studio.json"));
    await writeFile(path.join(project, "omega.agent.json"), JSON.stringify({ id: "a", name: "A", model: "echo", instructions: "Hi." }));
    const tokenFile = path.join(root, "token");
    await writeFile(tokenFile, "tok-12345678901234567890\n", { mode: 0o600 });
    vi.mocked(server.bundleProject).mockImplementation((() => { throw new Error("bundled"); }) as never);
    const phases: unknown[] = [];
    const c = capture();
    const io = { ...c.io, onDeploy: (event: unknown) => { phases.push(event); } };
    expect(await deployCommand(["--control-plane", "https://cp.example.com", "--token-file", tokenFile, "--project", project, "--build-command", "make"], io)).toBe(2);
    expect(server.bundleProject).not.toHaveBeenCalled();
    expect(phases).toEqual([]);
    expect(c.err.join("\n")).toContain("omega.studio.json");
    expect(c.err.join("\n")).not.toContain("bundled");
  });
});

describe("help surfaces", () => {
  it("names both flags in deploy help, build/dockerfile usage and the option sources", () => {
    for (const text of [deployHelp(), imageUsage("build"), imageUsage("dockerfile")]) {
      expect(text).toContain("--install-command");
      expect(text).toContain("--build-command");
    }
    for (const flag of ["--install-command", "--build-command"]) {
      expect(OPTION_SOURCES.some((entry) => entry.options.includes(flag) && entry.families?.includes("deploy"))).toBe(true);
    }
  });
});
