// DockerSandboxPolicy: pin the Docker CLI you trust. Capture its SHA-256 and file identity once, when
// you deploy; the sandbox checks both before every call and refuses a changed binary.
import { createHash } from "node:crypto";
import { readFile, stat } from "node:fs/promises";
import { DockerSandbox } from "@omega/core";

export async function main(root: string, dockerPath = "/usr/bin/docker") {
  const info = await stat(dockerPath, { bigint: true });
  const sandbox = new DockerSandbox({
    mode: "docker",
    image: "node:22-slim",
    root,
    network: "none", // (1)
    inheritEnv: false,
    dockerExecutable: {
      path: dockerPath,
      sha256: createHash("sha256").update(await readFile(dockerPath)).digest("hex"), // (2)
      fileIdentity: { device: info.dev, inode: info.ino } // (3)
    }
  });
  return sandbox.run({ command: "node", args: ["--version"] }); // (4)
}
