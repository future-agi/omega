// The command behind the callback provider's output block: it mounts a stand-in secrets directory
// (one secret file, and a CERTS directory where a file is expected) and runs files.ts over it.
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/options-rem/ot3/omega-callback-secret-provider-options/files-output.ts
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { main as example } from "./files.ts";

export function mountSecrets() {
  const directory = mkdtempSync(join(tmpdir(), "omega-secrets-"));
  writeFileSync(join(directory, "ORDERS_TOKEN"), "tok-orders\n");
  mkdirSync(join(directory, "CERTS"));
  return { directory, remove: () => rmSync(directory, { recursive: true, force: true }) };
}

export async function main() {
  const mount = mountSecrets();
  try {
    return await example(mount.directory);
  } finally {
    mount.remove();
  }
}

if (process.argv[1] === import.meta.filename) await main();
