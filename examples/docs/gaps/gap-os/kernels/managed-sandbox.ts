// A managed sandbox with brokered secrets: a named workspace gets one granted secret for one
// command, a command that asks for an ungranted secret is refused before it runs, the workspace is
// hibernated into the artifact store and resumed with its files, and the meter and the secret audit
// show what happened without ever holding a secret value.
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  ManagedSandboxError,
  createArtifactFs,
  createLocalSandboxProvider,
  createManagedSandbox,
  createSecretBroker
} from "@omega/core";

const PRINT_TOKEN = "console.log(`token set: ${(process.env.REGISTRY_TOKEN ?? '').length > 0}`)";

export async function main() {
  const root = await mkdtemp(join(tmpdir(), "omega-managed-"));
  const vault: Record<string, string> = { REGISTRY_TOKEN: "docs-example-registry-token" }; // (1)
  const broker = createSecretBroker({
    source: { get: (key) => vault[key] },
    ledgerPath: join(root, "secrets.jsonl")
  });
  broker.grant({
    key: "REGISTRY_TOKEN",
    scope: { kind: "label", label: "release" },
    reason: "publish step"
  });
  const sandboxes = createManagedSandbox({
    provider: createLocalSandboxProvider({ baseDir: root }),
    artifacts: createArtifactFs({ root: join(root, "artifacts") }), // (2)
    secretBroker: broker,
    rootDir: join(root, "managed")
  });
  const id = "release-desk";
  try {
    await sandboxes.allocate({ id, label: "release", spec: { files: { VERSION: "2.5.0\n" } } });
    const publish = await sandboxes.exec(id, {
      command: "node",
      args: ["-e", PRINT_TOKEN],
      secretKeys: ["REGISTRY_TOKEN"] // (3)
    });
    console.log(`publish: ${publish.stdout.trim()}`);
    try {
      await sandboxes.exec(id, { command: "true", secretKeys: ["DATABASE_URL"] });
    } catch (error) {
      if (!(error instanceof ManagedSandboxError)) throw error;
      console.log(`asks for DATABASE_URL: ${error.code}`); // (4)
    }
    const parked = await sandboxes.hibernate(id); // (5)
    console.log(`hibernate: ${parked.state}, snapshot kept in the artifact store`);
    await sandboxes.resume(id);
    const version = await sandboxes.exec(id, { command: "cat", args: ["VERSION"] });
    console.log(`resume: ${sandboxes.get(id)?.state}, VERSION ${version.stdout.trim()}`);
    const meter = sandboxes.report(id); // (6)
    console.log(`meter: ${meter.execCount} execs, ${meter.outputBytes} output bytes`);
    const audit = broker.audit().map((entry) => `${entry.kind} ${entry.key}`);
    console.log(`secret audit: ${audit.join(", ")}`);
    return { publish, meter, audit: broker.audit() };
  } finally {
    await sandboxes.destroy(id).catch(() => undefined);
    sandboxes.close?.();
    await rm(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
