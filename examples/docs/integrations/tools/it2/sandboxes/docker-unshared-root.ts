// Before its first command starts, DockerSandbox checks that the container sees `root`: it writes a
// probe file there on the host and reads it back from the container. A runtime that does not share the
// folder with its VM (Colima shares only your home folder; native Linux Docker shares every folder)
// would mount an empty folder of its own, so the sandbox throws, naming the folder and how to share it.
import { mkdir, mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandbox } from "@omega/core";

export async function main(dockerExecutable = "/usr/bin/docker", image = "alpine:3.19") {
  await mkdir(join(process.cwd(), ".omega", "tmp"), { recursive: true });
  const parents = [
    ["under .omega/tmp", join(process.cwd(), ".omega", "tmp")], // (1)
    ["under the temp folder", tmpdir()] // (2)
  ] as const;
  const lines: string[] = [];
  for (const [label, parent] of parents) {
    const root = await mkdtemp(join(parent, "omega-docker-share-"));
    try {
      const sandbox = new DockerSandbox({ mode: "docker", image, root, network: "none", inheritEnv: false, dockerExecutable });
      await sandbox.run({ command: "true" }); // (3)
      lines.push(`${label}: the container sees root`);
    } catch (error) {
      lines.push(`${label}: ${(error as Error).message.replace(root, "<root>")}`); // (4)
    } finally {
      await rm(root, { recursive: true, force: true });
    }
  }
  for (const line of lines) console.log(line);
  return lines;
}
