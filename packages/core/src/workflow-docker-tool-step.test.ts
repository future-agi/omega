// A workflow tool step whose sandbox is docker with `containerWorkspaceRoot` runs its command where the
// step asks. `sandboxPolicyFromConfig` (workflow.ts) used to drop the field, so the container mounted the
// root at `/workspace` and a command's `cwd` resolved against `/workspace` (lane R1-cli-B, verify
// MEDIUM-4).
//
// No Docker daemon is needed: the Docker CLI is a stand-in file, and LocalSandbox.run, which
// DockerSandbox uses to call it, plays the daemon and records each `docker` argument list (the same
// stand-in as sandbox-docker-loud-failures.test.ts).
import { createHash } from "node:crypto";
import { chmod, mkdir, mkdtemp, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import {
  AgentWorkflowRunner,
  EchoModelProvider,
  LocalSandbox,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  createSandbox,
  defineTool,
  type AgentWorkflow,
  type SandboxCommandResult,
  type SandboxPolicy,
  type SandboxRunCommand
} from "./index.js";

const originalLocalSandboxRun = LocalSandbox.prototype.run;
const scratch: string[] = [];

afterEach(async () => {
  LocalSandbox.prototype.run = originalLocalSandboxRun;
  await Promise.all(scratch.splice(0).map((dir) => rm(dir, { recursive: true, force: true })));
});

async function scratchDir(prefix: string): Promise<string> {
  const dir = await realpath(await mkdtemp(path.join(tmpdir(), prefix)));
  scratch.push(dir);
  return dir;
}

const ok = (stdout = ""): SandboxCommandResult => ({ exitCode: 0, stdout, stderr: "", timedOut: false, timeoutMs: 5_000 });

/** Plays the daemon for `docker`: records each call, and shows the host root through the bind mount. */
function fakeDaemon(docker: string): string[][] {
  const calls: string[][] = [];
  let present = false;
  let labels: Record<string, string> = {};
  const id = createHash("sha256").update(docker).digest("hex");
  LocalSandbox.prototype.run = async function (this: LocalSandbox, command: SandboxRunCommand) {
    if (command.command !== docker) return originalLocalSandboxRun.call(this, command);
    const args = [...(command.args ?? [])];
    calls.push(args);
    if (args[0] === "create") {
      labels = {};
      args.forEach((arg, index) => {
        if (arg !== "--label") return;
        const [key, ...value] = args[index + 1]!.split("=");
        labels[key!] = value.join("=");
      });
      present = true;
      return ok(`${id}\n`);
    }
    if (args[0] === "container" && args[1] === "inspect") {
      return present ? ok(JSON.stringify([id, labels, { Running: false, Paused: false }])) : { ...ok(), exitCode: 1, stderr: "Error: No such container" };
    }
    if (args[0] === "start") return ok("ran\n");
    if (args[0] === "rm") present = false;
    if (args[0] === "cp") {
      // The mount probe: the file is there because the bind mount shows the host root.
      return ok("probe.tar");
    }
    return ok();
  };
  return calls;
}

async function runDockerToolStep(containerWorkspaceRoot: string | undefined): Promise<{ readonly create: string[]; readonly root: string }> {
  const dir = await scratchDir("omega-workflow-docker-");
  await mkdir(path.join(dir, "bin"));
  const docker = path.join(dir, "bin", "docker");
  await writeFile(docker, "#!/bin/sh\nexit 99\n", "utf8");
  await chmod(docker, 0o755);
  const root = await scratchDir("omega-workflow-docker-root-");
  await mkdir(path.join(root, "src"));
  const calls = fakeDaemon(docker);
  const tools = new ToolRegistry().register(
    defineTool({
      name: "where",
      description: "Runs pwd in src/ inside the step's sandbox.",
      inputSchema: { type: "object", properties: {} },
      execute: async (_input, context) => ({ stdout: (await context.sandbox.run({ command: "pwd", cwd: "src" })).stdout })
    })
  );
  const sandbox = {
    mode: "docker",
    image: "img:1",
    root,
    network: "none",
    ...(containerWorkspaceRoot !== undefined ? { containerWorkspaceRoot } : {})
  };
  const workflow: AgentWorkflow = {
    id: "docker-tool-step",
    name: "Docker tool step",
    entryNodeIds: ["step"],
    outputNodeId: "final",
    nodes: [
      { id: "step", kind: "tool", config: { tool: "where", sandbox } },
      { id: "final", kind: "output", config: { inputFrom: "nodes.step.content" } }
    ],
    edges: [{ id: "step-final", source: "step", target: "final" }]
  };
  const result = await new AgentWorkflowRunner({
    runtime: new OmegaRuntime({
      providers: new ProviderRegistry().register(new EchoModelProvider()),
      tools,
      // The default factory with the stand-in Docker CLI: the step's own policy decides the mount.
      sandboxFactory: (agent) => createSandbox({ ...agent.sandbox, dockerExecutable: docker } as SandboxPolicy)
    })
  }).run(workflow, { input: "go" });
  expect(result.status).toBe("succeeded");
  const create = calls.find((args) => args[0] === "create");
  expect(create, "docker create was called").toBeDefined();
  return { create: create!, root };
}

const after = (args: readonly string[], flag: string) => args[args.indexOf(flag) + 1];

describe.skipIf(process.platform === "win32")("a docker workflow tool step and containerWorkspaceRoot", () => {
  it("mounts the root at the step's containerWorkspaceRoot, and resolves the command's cwd against it", async () => {
    const { create, root } = await runDockerToolStep("/app");
    expect(after(create, "-v")).toBe(`${root}:/app`);
    expect(after(create, "-w")).toBe("/app/src");
  });

  it("without containerWorkspaceRoot the step keeps /workspace (the control)", async () => {
    const { create, root } = await runDockerToolStep(undefined);
    expect(after(create, "-v")).toBe(`${root}:/workspace`);
    expect(after(create, "-w")).toBe("/workspace/src");
  });
});
