// ManagedSandboxDeps and AllocateManagedSandboxInput: with rootDir the registry and the meter live
// on disk and a second runtime reads them back; a tenant id namespaces every record; a destroyed id
// is gone for good.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ManagedSandboxError,
  createArtifactFs,
  createLocalSandboxProvider,
  createManagedSandbox
} from "@omega/core";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-managed-state-"));
  const deps = (tenantId: string) => ({
    provider: createLocalSandboxProvider({ baseDir: root }),
    artifacts: createArtifactFs({ root: join(root, "artifacts") }),
    tenantId, // (1)
    rootDir: join(root, "managed"), // (2)
    nowIso: () => "2026-09-27T09:00:00.000Z"
  });
  try {
    const acme = createManagedSandbox(deps("acme"));
    const spec = { prefix: "desk-" };
    const desk = await acme.allocate({ id: "desk", label: "support", spec }); // (3)
    await acme.exec("desk", { command: "echo", args: ["hello"] });
    await acme.hibernate("desk");

    const acmeAgain = createManagedSandbox(deps("acme")); // (4)
    const globex = createManagedSandbox(deps("globex"));
    const seen = {
      acme: acmeAgain.get("desk")?.state,
      acmeExecs: acmeAgain.report("desk").execCount,
      globex: globex.get("desk")?.state ?? "not visible"
    };
    await acmeAgain.destroy("desk");
    let reused = "";
    try {
      await acmeAgain.allocate({ id: "desk" }); // (5)
    } catch (error) {
      reused = (error as ManagedSandboxError).code;
    }
    return { desk, seen, reused };
  } finally {
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  const { seen, reused } = await main();
  console.log(JSON.stringify({ seen, reused }));
}
