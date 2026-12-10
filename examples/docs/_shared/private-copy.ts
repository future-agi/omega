// Official run evidence is refused unless only its owner can write it. A checkout made under umask 002
// leaves the committed run fixtures group-writable, so examples read a private copy instead.
import { chmod, cp, mkdtemp, readdir } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

/** A private copy of the directory at `dir`: directories 0700 and files 0600, whatever the umask. A trailing slash is kept. */
export async function privateCopy(dir: URL): Promise<string> {
  const copy = await mkdtemp(join(tmpdir(), "omega-docs-private-"));
  await cp(fileURLToPath(dir), copy, { recursive: true });
  await ownerOnly(copy);
  return dir.pathname.endsWith("/") ? `${copy}/` : copy;
}

async function ownerOnly(dir: string): Promise<void> {
  await chmod(dir, 0o700);
  for (const entry of await readdir(dir, { withFileTypes: true })) {
    const path = join(dir, entry.name);
    if (entry.isDirectory()) await ownerOnly(path);
    else await chmod(path, 0o600);
  }
}
