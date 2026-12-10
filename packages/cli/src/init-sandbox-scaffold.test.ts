import { createServer } from "node:http";
import { mkdtemp, readFile, realpath, rm, stat } from "node:fs/promises";
import type { AddressInfo } from "node:net";
import { tmpdir } from "node:os";
import path from "node:path";
import { createSandbox, validateAgentSpec, type AgentSpec } from "@omega/core";
import { afterEach, describe, expect, it, vi } from "vitest";
import { initCommand, type InitCommandResult } from "./init-command.js";

/** Loaded on use, so the cases that do not need it run against a build that lacks it. */
async function prepareRunSpecSandbox(...args: Parameters<typeof import("./run-spec-file.js")["prepareRunSpecSandbox"]>) {
  return (await import("./run-spec-file.js")).prepareRunSpecSandbox(...args);
}

/**
 * What `omega init` writes into the spec's sandbox, and what that sandbox then does. Each case is a probe
 * from the framework audit made a test: the first command used to fail on a missing root, every command
 * could read the model key, a docker scaffold named the container path as its host root, and `--category`
 * was ignored.
 */
const silent = { stdout: { write: () => undefined }, stderr: { write: () => undefined } };
const dirs: string[] = [];

async function scaffold(args: readonly string[]): Promise<{ readonly dir: string; readonly spec: AgentSpec; readonly result: InitCommandResult }> {
  const dir = await mkdtemp(path.join(tmpdir(), "omega-init-sandbox-"));
  dirs.push(dir);
  let out = "";
  const code = await initCommand([dir, "--model", "echo", "--json", ...args], { stdout: { write: (chunk: string) => void (out += chunk) } });
  expect(code).toBe(0);
  const spec = JSON.parse(await readFile(path.join(dir, "omega.agent.json"), "utf8")) as AgentSpec;
  return { dir, spec, result: JSON.parse(out) as InitCommandResult };
}

/**
 * Where a local sandbox cannot hold `network: "none"` (Ubuntu 24.04's default, GitHub's ubuntu-24.04
 * runners, Windows), the sandbox host check (`describeSandboxNetworkNoneHost`, where @omega/core has it)
 * has `omega init` check the host before it writes the spec: where Docker answers it writes a Docker sandbox with network
 * none, and otherwise it keeps the local sandbox, whose shell commands are then refused with a message
 * ending `Fix: <fix>.`. Its `--json` result carries the host's answer as `sandbox.networkNoneHost`.
 * Without that check every host takes the local path; with it, the first-command cases below accept
 * exactly its two other outcomes, with its messages.
 */
type HostOutcome = "local" | "moved-to-docker" | "refused";
function hostOutcome(result: InitCommandResult, spec: AgentSpec): { readonly outcome: HostOutcome; readonly line?: string } {
  const answer = (result as { readonly sandbox?: { readonly line?: string; readonly networkNoneHost?: { readonly enforceable?: boolean } } }).sandbox;
  if (answer?.networkNoneHost?.enforceable !== false) return { outcome: "local" };
  return { outcome: spec.sandbox?.mode === "docker" ? "moved-to-docker" : "refused", ...(answer.line !== undefined ? { line: answer.line } : {}) };
}
const MOVED_TO_DOCKER_LINE = /^Sandbox: docker \(node:22-bookworm\), network none: a local sandbox cannot enforce network "none" on this host \(.+\), and Docker \S+ can enforce it$/u;
const REFUSED_LINE = /^Sandbox: local, network none cannot be enforced on this host \(.+\), so its shell commands will be refused\. Fix: .+$/u;
const REFUSED_COMMAND = /^Sandbox network 'none' cannot be enforced for a local command on this host, so the command was refused: .+\.(?: Fix: .+\.)?$/u;

afterEach(async () => {
  vi.unstubAllEnvs();
  await Promise.all(dirs.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

describe("omega init: the local sandbox runs its first command", () => {
  it("creates .omega/workspace, owner-only, and the first command succeeds before any file is written", async () => {
    const { dir, spec, result } = await scaffold([]);
    const root = path.join(dir, ".omega", "workspace");
    const info = await stat(root);
    expect(info.isDirectory()).toBe(true);
    expect(info.mode & 0o777).toBe(0o700);
    const host = hostOutcome(result, spec);
    if (host.outcome === "moved-to-docker") {
      // The same root, in a container with no network; running it needs Docker, which this case does not start.
      expect(host.line).toMatch(MOVED_TO_DOCKER_LINE);
      expect(spec.sandbox).toMatchObject({ mode: "docker", image: "node:22-bookworm", root: ".omega/workspace", network: "none" });
      return;
    }
    const sandbox = createSandbox((await prepareRunSpecSandbox(spec, path.join(dir, "omega.agent.json"))).sandbox);
    const run = sandbox.run({ command: "node", args: ["-e", "process.stdout.write(process.cwd())"] });
    if (host.outcome === "refused") {
      expect(host.line).toMatch(REFUSED_LINE);
      await expect(run).rejects.toThrow(REFUSED_COMMAND);
      return;
    }
    const first = await run;
    expect(first.exitCode).toBe(0);
    expect(await realpath(first.stdout)).toBe(await realpath(root));
  });

  // The `network: "none"` half lands with the local network confinement (sandbox lane); until a LocalSandbox
  // reports a `network` line this case has nothing to check and is skipped.
  it("the scaffold's network: none keeps a command off a server on this machine", async (context) => {
    const { dir, spec } = await scaffold([]);
    expect(spec.sandbox?.network).toBe("none");
    const sandbox = createSandbox((await prepareRunSpecSandbox(spec, path.join(dir, "omega.agent.json"))).sandbox);
    const report = (sandbox as { describeConfinement?: () => Record<string, unknown> }).describeConfinement?.();
    if (report?.network === undefined) {
      context.skip();
    }
    const server = createServer((_request, response) => response.end("reached"));
    await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
    try {
      const url = `http://127.0.0.1:${(server.address() as AddressInfo).port}/`;
      const script = `fetch(${JSON.stringify(url)}).then(r=>r.text()).then(t=>console.log("net:"+t),()=>console.log("net:blocked"))`;
      const outcome = await sandbox.run({ command: "node", args: ["-e", script] }).then((result) => result.stdout.trim(), (error: Error) => `refused: ${error.message}`);
      expect(outcome).not.toBe("net:reached");
    } finally {
      server.close();
    }
  });
});

describe("omega init: the model key stays with the runtime", () => {
  it.each([["local"], ["docker"], ["auto"]])("--sandbox %s names no model key in secretEnv", async (mode) => {
    const { spec } = await scaffold(["--sandbox", mode]);
    expect(spec.sandbox?.secretEnv ?? []).not.toContain("OMEGA_MODEL_API_KEY");
  });

  it("a command in the local scaffold cannot read OMEGA_MODEL_API_KEY", async () => {
    vi.stubEnv("OMEGA_MODEL_API_KEY", "sk-model-key-from-host-PROBE");
    const { dir, spec, result: init } = await scaffold([]);
    const host = hostOutcome(init, spec);
    // Moved to Docker, the spec still names no model key (the case above); refused, no command runs at all.
    if (host.outcome === "moved-to-docker") return expect(spec.sandbox?.secretEnv ?? []).not.toContain("OMEGA_MODEL_API_KEY");
    const sandbox = createSandbox((await prepareRunSpecSandbox(spec, path.join(dir, "omega.agent.json"))).sandbox);
    const run = sandbox.run({ command: "node", args: ["-e", "process.stdout.write('key:' + (process.env.OMEGA_MODEL_API_KEY ?? ''))"] });
    if (host.outcome === "refused") return expect(run).rejects.toThrow(REFUSED_COMMAND);
    expect((await run).stdout).toBe("key:");
  });
});

describe("omega init: exactly the sandbox the scaffold chose", () => {
  it("--sandbox docker mounts a host directory in the project at /workspace", async () => {
    const { dir, spec } = await scaffold(["--sandbox", "docker"]);
    expect(spec.sandbox).toEqual({
      mode: "docker",
      image: "omega-agent-sandbox:latest",
      root: ".omega/workspace",
      containerWorkspaceRoot: "/workspace",
      network: "full",
      timeoutMs: 60000,
      inheritEnv: false,
      commandAllowlist: ["node", "python3"]
    });
    expect(validateAgentSpec(spec).ok).toBe(true);
    // The host side of the mount exists, so a file write works with no container running.
    const sandbox = createSandbox((await prepareRunSpecSandbox(spec, path.join(dir, "omega.agent.json"))).sandbox);
    await sandbox.writeFile("probe.txt", "x");
    expect(await readFile(path.join(dir, ".omega", "workspace", "probe.txt"), "utf8")).toBe("x");
  });

  it("--sandbox docker on a brief planned for a local sandbox still mounts .omega/workspace", async () => {
    const { spec } = await scaffold(["--sandbox", "docker", "--category", "personal"]);
    expect(spec.sandbox).toMatchObject({ mode: "docker", root: ".omega/workspace", containerWorkspaceRoot: "/workspace" });
  });

  it("--sandbox none writes mode none and nothing else", async () => {
    const { spec } = await scaffold(["--sandbox", "none"]);
    expect(spec.sandbox).toEqual({ mode: "none" });
  });

  it("--sandbox local writes the local policy with no container fields", async () => {
    const { spec } = await scaffold(["--sandbox", "local"]);
    expect(spec.sandbox).toEqual({
      mode: "local",
      root: ".omega/workspace",
      network: "none",
      timeoutMs: 60000,
      inheritEnv: false,
      commandAllowlist: ["node", "python3"]
    });
  });
});

describe("omega init --category", () => {
  const distinctive = {
    personal: "calendar_lookup",
    enterprise: "approval_request",
    realtime: "handoff_to_human",
    engineering: "terminal_exec",
    research: "web_search"
  } as const;

  it.each(Object.keys(distinctive) as (keyof typeof distinctive)[])("--category %s writes that category's template", async (category) => {
    // A neutral directory name: the default brief used to carry it, and its words picked the category.
    const { result, spec } = await scaffold(["--category", category, "--name", "C Engineering"]);
    expect(result.category).toBe(category);
    expect(spec.tools).toContain(distinctive[category]);
  });

  it("an explicit --category wins over a brief whose words point elsewhere", async () => {
    const { result } = await scaffold(["--category", "realtime", "--brief", "Fix failing tests in our repo."]);
    expect(result.category).toBe("realtime");
  });

  it("without --category the default brief still compiles to enterprise", async () => {
    const { result } = await scaffold(["--name", "Catdemo"]);
    expect(result.category).toBe("enterprise");
  });
});
