// LocalSandboxPolicy.confinedDeletePrograms: a denylisted delete program that is asked about
// instead of refused, only while the shell is kernel-confined.
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { LocalSandbox } from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-delete-"));
  await writeFile(join(root, "build.log"), "old\n");
  const sandbox = new LocalSandbox({
    mode: "local",
    root,
    confineShell: "auto",
    commandDenylist: ["rm"],
    confinedDeletePrograms: ["rm"], // (1)
    antiLeak: { readOnlyPaths: [".git"] } // (2)
  });
  try {
    const command = { command: "bash", args: ["-lc", "rm build.log"] };
    const inspection = await sandbox.inspectCommand(command);
    const line = inspection.refusal !== undefined
      ? `refused: ${inspection.refusal}`
      : `asks first: ${inspection.unresolved.map((item) => item.factor).join(", ")}`; // (3)
    console.log(line);
    return { line, confined: sandbox.describeConfinement().shell.writeConfinement === "enforced" };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
