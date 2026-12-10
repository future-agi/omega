// binaryPath, image and timeoutMs of isContainerRuntimeAvailable, each shown against a stand-in
// container CLI: a shell script that answers the probe's `run` as a runtime would, so no container
// runtime is needed.
import { chmod, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { isContainerRuntimeAvailable } from "@omega/core";

// A runtime that holds one image, alpine:latest, and records the arguments it was run with.
const oneImageCli = (dir: string) => `#!/bin/sh
for arg in "$@"; do image=$last; last=$arg; done
echo "$*" > '${dir}/last-run.txt'
[ "$image" = "alpine:latest" ] && exit 0
echo "Unable to find image '$image' locally" >&2
echo "docker: Error response from daemon: manifest for $image not found: manifest unknown." >&2
exit 125
`;
// A runtime whose daemon takes two seconds to run any container.
const slowCli = "#!/bin/sh\nexec sleep 2\n";

async function standIn(dir: string, name: string, script: string) {
  const path = join(dir, name);
  await writeFile(path, script);
  await chmod(path, 0o755);
  return path;
}

export async function main() {
  const dir = await mkdtemp(join(tmpdir(), "omega-probe-"));
  try {
    const docker = await standIn(dir, "docker", oneImageCli(dir));
    const slow = await standIn(dir, "slow-docker", slowCli);
    const image = "alpine:latest";
    const cases = [
      ["working runtime", { binaryPath: docker, image }], // (1)
      ["missing CLI", { binaryPath: join(dir, "podman"), image }],
      ["missing image", { binaryPath: docker, image: "omega/missing:1" }], // (2)
      ["slow, timeoutMs 300", { binaryPath: slow, image, timeoutMs: 300 }], // (3)
      ["slow, timeoutMs 5000", { binaryPath: slow, image, timeoutMs: 5_000 }]
    ] as const;
    const lines: string[] = [];
    const probes = [];
    for (const [label, config] of cases) {
      const probe = await isContainerRuntimeAvailable(config);
      probes.push(probe);
      // The first line of the runtime's error, unless it names the temporary directory.
      const why = probe.detail?.split("\n")[0] ?? "";
      lines.push(`${label}: ${probe.reason}${why && !why.includes(dir) ? ` (${why})` : ""}`);
      if (probe.reason === "ok" && config.binaryPath === docker) {
        lines.push(`  args: ${(await readFile(join(dir, "last-run.txt"), "utf8")).trim()}`);
      }
    }
    for (const line of lines) console.log(line);
    return { probes, lines };
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
