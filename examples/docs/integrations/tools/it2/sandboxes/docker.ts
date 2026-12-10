// Run commands in a real container with DockerSandbox: each command gets a fresh container, sees the
// workspace folder, has no network, and is capped on memory and CPU. Files it writes land on the host.
// The workspace is under .omega/tmp in the current directory: Colima and Docker Desktop share only
// some host folders with containers (Colima: your home directory), and the system temp folder is
// often not one of them.
import { mkdir, mkdtemp, readFile, rm } from "node:fs/promises";
import { join } from "node:path";
import { DockerSandbox, isContainerRuntimeAvailable } from "@omega/core";

export async function main(dockerExecutable = "/usr/bin/docker", image = "alpine:3.19") {
  const probe = await isContainerRuntimeAvailable({ binaryPath: dockerExecutable, image, timeoutMs: 30_000 }); // (1)
  if (!probe.available) {
    console.log(`no container runtime: ${probe.reason}`);
    return { probe };
  }
  await mkdir(join(process.cwd(), ".omega", "tmp"), { recursive: true });
  const root = await mkdtemp(join(process.cwd(), ".omega", "tmp", "docker-sandbox-"));
  try {
    const sandbox = new DockerSandbox({
      mode: "docker",
      image, // (2)
      root, // (3)
      network: "none", // (4)
      inheritEnv: false,
      memory: "256m", // (5)
      cpus: 1,
      dockerExecutable // (6)
    });
    const where = await sandbox.run({ command: "sh", args: ["-c", "uname -s; cat /etc/alpine-release"] });
    console.log(`runs on: ${where.stdout.trim().split("\n").join(", alpine ")}`);

    const write = await sandbox.run({ command: "sh", args: ["-c", "echo built > out.txt && ls"] }); // (7)
    console.log(`wrote: ${write.stdout.trim()}; host sees: ${(await readFile(join(root, "out.txt"), "utf8")).trim()}`);

    const net = await sandbox.run({ command: "wget", args: ["-q", "-T", "3", "-O-", "http://example.com"] }); // (8)
    console.log(`network: exit code ${net.exitCode}, ${net.stderr.trim().split("\n")[0]}`);

    const slow = await sandbox.run({ command: "sleep", args: ["30"], timeoutMs: 2_000 }); // (9)
    console.log(`sleep 30 with a 2 s limit: timedOut ${slow.timedOut}`);
    return { probe, where, write, net, slow };
  } catch (error) {
    if (!(error instanceof Error) || !error.message.startsWith("DockerSandbox root ") ||
        !error.message.includes("it runs with user-namespace remapping (userns-remap)")) throw error;
    console.log(`refused: ${error.message.replace(/[\r\n]+/g, " ")}`);
    return { probe, refused: error.message };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main(process.argv[2], process.argv[3]);
