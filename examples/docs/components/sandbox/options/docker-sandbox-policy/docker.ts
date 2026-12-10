// DockerSandboxPolicy: a container per command, and file operations on the host root. Building the
// sandbox validates its own fields; the file tools run on the host with LocalSandbox's checks.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { DockerSandbox, type DockerSandboxPolicy } from "@omega/core";

export async function main(dockerExecutable = "/usr/bin/docker") {
  const root = await mkdtemp(join(tmpdir(), "omega-docker-"));
  const policy: DockerSandboxPolicy = {
    mode: "docker",
    image: "node:22-slim", // (1)
    root,
    network: "none", // (2)
    inheritEnv: false,
    containerWorkspaceRoot: "/src", // (3)
    dockerExecutable, // (4)
    antiLeak: { forbiddenPaths: [".env"] }
  };
  const lines: string[] = [];
  const attempt = async (label: string, run: () => unknown) => {
    try {
      await run();
      lines.push(`${label}: ok`);
    } catch (error) {
      lines.push(`${label}: ${(error as Error).message}`);
    }
  };
  try {
    const sandbox = new DockerSandbox(policy);
    await attempt("writeFile notes.md", () => sandbox.writeFile("notes.md", "# Notes\n"));
    await attempt("writeFile ../x", () => sandbox.writeFile("../x", "x"));
    await attempt("readFile .env", () => sandbox.readFile(".env"));
    await attempt("containerWorkspaceRoot src", () =>
      new DockerSandbox({ ...policy, containerWorkspaceRoot: "src" }));
    await attempt("dockerExecutable docker", () =>
      new DockerSandbox({ ...policy, dockerExecutable: "docker" }));
  } finally {
    await rm(root, { recursive: true, force: true });
  }
  for (const line of lines) console.log(line);
  return lines;
}

if (process.argv[1] === import.meta.filename) await main();
