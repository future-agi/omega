// LocalSandboxPolicy.confineShell, extraWritablePaths and kernelReadableProtectedPaths: kernel
// confinement of the commands the sandbox spawns, where the host has a mechanism (macOS seatbelt).
import { mkdir, mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main(extraWritable = join(tmpdir(), "omega-cache")) {
  const root = await mkdtemp(join(tmpdir(), "omega-confined-"));
  await mkdir(join(root, ".ssh"));
  await writeFile(join(root, ".ssh/id_ed25519"), "PRIVATE KEY");
  await writeFile(join(root, "creds"), "SERVICE KEY");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    confineShell: "auto", // (1)
    extraWritablePaths: [extraWritable], // (2)
    kernelReadableProtectedPaths: ["creds"], // (3)
    antiLeak: { forbiddenPaths: [".ssh", "creds"] }
  });
  // The file names are built at run time, so only the kernel, not the text guard, can see them.
  const read = (file: string) => sandbox.run({
    command: "node",
    args: ["-e", `process.stdout.write(require('fs').readFileSync(${file}, 'utf8'))`]
  });
  try {
    const report = sandbox.describeConfinement().shell;
    const ssh = await read("'.ss' + 'h/id_ed25519'");
    const creds = await read("'cre' + 'ds'");
    const lines = [
      `mechanism: ${report.mechanism}, shell writes: ${report.writeConfinement}`,
      `extra writable path admitted: ${report.writableRoots.some((p) => p.endsWith("cache"))}`,
      `read .ssh/id_ed25519: ${ssh.exitCode === 0 ? ssh.stdout : "refused by the kernel"}`,
      `read creds: ${creds.exitCode === 0 ? creds.stdout : "refused by the kernel"}`
    ];
    for (const line of lines) console.log(line);
    return { lines, report };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
