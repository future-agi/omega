// MachineExecSandboxProviderOptions: the machine, the docker CLI, and the default timeout, output
// cap and artifact ceiling. A stand-in docker CLI plays the machine container: it runs each
// `docker exec` on the host, with the container's /workspaces moved under a temporary directory,
// so the example needs no Docker and starts no container.
import { chmod, mkdtemp, readFile, realpath, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createArtifactFs, createMachineExecSandboxProvider, type MachineRecord } from "@omega/core";

const CONTAINER = "omega-machine-1";

// Runs `exec -i [--env K[=V]]... <container> <program> [args...]` on the host, like `docker exec`.
const standInDocker = (root: string) => `#!${process.execPath}
const { spawn } = require("node:child_process");
const { appendFileSync } = require("node:fs");
const root = ${JSON.stringify(root)};
const args = process.argv.slice(2);
appendFileSync(root + "/docker-calls.log", args.slice(0, 2).join(" ") + "\\n");
process.on("SIGTERM", () => process.exit(0)); // the real CLI also exits 0 when it is stopped
const env = { PATH: "/usr/bin:/bin" };
let i = args[1] === "-i" ? 2 : 1;
for (; args[i] === "--env"; i += 2) {
  const [key, ...value] = args[i + 1].split("=");
  env[key] = value.length > 0 ? value.join("=") : process.env[key];
}
if (args[i] !== ${JSON.stringify(CONTAINER)}) {
  console.error("Error response from daemon: No such container: " + args[i]);
  process.exit(1);
}
const inside = (s) => s.replaceAll("/workspaces", root + "/workspaces").replaceAll("/tmp/.omega-machine-exec", root + "/pids");
const outside = (s) => s.replaceAll(root + "/workspaces", "/workspaces");
const [program, ...rest] = args.slice(i + 1).map(inside);
const child = spawn(program, rest, { env, stdio: ["pipe", "pipe", "inherit"] });
process.stdin.pipe(child.stdin);
child.stdout.on("data", (chunk) => process.stdout.write(outside(chunk.toString("latin1")), "latin1"));
child.on("close", (code, signal) => process.stdout.write("", () => process.exit(signal ? 0 : (code ?? 1)))); // stopped with the CLI: 0
`;

function refusal(make: () => unknown): string {
  try {
    make();
    return "accepted";
  } catch (error) {
    const { code, message } = error as { code: string; message: string };
    return `${code}: ${message}`;
  }
}

export async function main() {
  const root = await realpath(await mkdtemp(join(tmpdir(), "omega-machine-"))); // (1)
  const artifacts = createArtifactFs({ root: join(root, "artifacts") });
  const docker = join(root, "docker");
  await writeFile(docker, standInDocker(root));
  await chmod(docker, 0o755);
  try {
    const terminated = { machineId: "m-7", providerRef: CONTAINER, state: "terminated" };
    const lines = [
      `bad providerRef: ${refusal(() => createMachineExecSandboxProvider({ machine: { providerRef: "-rm" } }))}`, // (2)
      `terminated machine: ${refusal(() =>
        createMachineExecSandboxProvider({ machine: terminated as unknown as MachineRecord })
      )}`
    ];

    const provider = createMachineExecSandboxProvider({
      machine: { providerRef: CONTAINER },
      dockerBinary: docker, // (3)
      defaultTimeoutMs: 300, // (4)
      maxOutputBytes: 512, // (5)
      maxArtifactBytes: 1_024 // (6)
    });
    const workspace = await provider.createWorkspace({ files: { "small.txt": "x".repeat(600) } });
    const slow = await provider.exec(workspace, { command: "sleep", args: ["5"] });
    const loud = await provider.exec(workspace, { command: "sh", args: ["-c", "head -c 5000 /dev/zero | tr '\\0' x"] });
    await provider.exec(workspace, { command: "sh", args: ["-c", "head -c 5000 /dev/zero | tr '\\0' y > big.txt"] });
    const kept = await provider.collectArtifacts(workspace, ["small.txt"], artifacts);
    const refused = await provider.collectArtifacts(workspace, ["big.txt"], artifacts).then(
      () => "collected",
      (error: { code: string }) => `refused (${error.code})`
    );
    await provider.destroyWorkspace(workspace);

    const calls = (await readFile(join(root, "docker-calls.log"), "utf8")).trim().split("\n");
    lines.push(
      `workspace root: ${workspace.rootDir.replace(/ws_[\w-]+$/, "ws_<id>")}`,
      `docker calls: all ${calls.length > 0 ? "made to the stand-in" : "missing"}, as "${[...new Set(calls)].join('", "')}"`,
      `sleep 5: timedOut ${slow.timedOut}, exit code ${slow.exitCode}`,
      `5,000 bytes printed: ${loud.stdout.length} kept, truncated ${loud.truncated}`,
      `600-byte file: ${kept.length} artifact of ${kept[0]?.sizeBytes} bytes; 5,000-byte file: ${refused}`
    );
    for (const line of lines) console.log(line);
    return { lines, slow, loud, kept, refused, calls };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
