// Tutorial "Share your agent, team or skill", step 5, as CI runs it: the notes plugin from the how-to
// "Install a plugin" is installed from two different folders, the author's and a downloader's, each
// with its own HOME and OMEGA_HOME, and `omega plugins inspect` prints the same fingerprint in both.
// That is what lets an author paste the fingerprint in a README for others to compare. The
// temporary directory prints as <dir> and the fingerprint as <fingerprint>. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/share-your-agent/05-plugin.ts
import { mkdirSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { layOutPlugin } from "../../how-to/tools/ht1/install-a-plugin.ts";
import { omega } from "../../how-to/tools/ht1/omega-cli.ts";

/** Install the plugin laid out at `folder` (relative to `cwd`) and return its `integrity:` line. */
function installAndInspect(cwd: string, folder: string) {
  const home = join(cwd, "home");
  mkdirSync(home, { recursive: true });
  layOutPlugin(join(cwd, folder));
  const add = omega(["plugins", "add", `./${folder}`, "--disabled", "--yes"], cwd, home);
  const inspect = omega(["plugins", "inspect", "acme.notes"], cwd, home);
  const integrity = inspect.stdout.split("\n").find((line) => line.trim().startsWith("integrity:"));
  return { add, inspect, integrity: integrity?.trim() ?? "" };
}

export async function main() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-docs-share-plugin-")));
  try {
    const author = installAndInspect(join(dir, "author"), "notes-plugin");
    const downloader = installAndInspect(join(dir, "downloader"), "downloads/notes-plugin");
    const mask = (line: string) => line.replace(/sha256:[0-9a-f]{16}/, "sha256:<fingerprint>");
    console.log("$ omega plugins inspect acme.notes   # the author, in <dir>/author");
    console.log(`  ${mask(author.integrity)}`);
    console.log("$ omega plugins inspect acme.notes   # a downloader, in <dir>/downloader/downloads");
    console.log(`  ${mask(downloader.integrity)}`);
    const same = author.integrity !== "" && author.integrity === downloader.integrity;
    console.log(`same fingerprint in both folders: ${same}`);
    return { author, downloader, same };
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
