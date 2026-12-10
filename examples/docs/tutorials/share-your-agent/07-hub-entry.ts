// Tutorial "Share your agent, team or skill", step 7, as CI runs it: the translation team as an Omega
// Hub entry. It assembles hub/translation-team in a temp folder (the manifest and README in
// hub-entry/, the team's two files, a test and a package.json), runs the built CLI's
// `omega hub check translation-team --record` on it, then checks a copy whose tagline makes a
// guarantee, which the wording rule (R7) refuses. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts examples/docs/tutorials/share-your-agent/07-hub-entry.ts
import { copyFileSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { omega } from "../../how-to/tools/ht1/omega-cli.ts";

export const ENTRY_DIR = fileURLToPath(new URL("./hub-entry/", import.meta.url));
export const MANIFEST = join(ENTRY_DIR, "omega.hub.json");
const TEAM_FILES = [fileURLToPath(new URL("./01-team.ts", import.meta.url)), fileURLToPath(new URL("./02-no-key.ts", import.meta.url))];
export const GUARANTEE = "A translation team that guarantees perfect translations, one language per agent.";

/** Write hub/translation-team under `root`: what `omega hub new` plus moving the files in gives you. */
export function assemble(root: string): string {
  const dir = join(root, "hub", "translation-team");
  mkdirSync(dir, { recursive: true });
  copyFileSync(MANIFEST, join(dir, "omega.hub.json"));
  copyFileSync(join(ENTRY_DIR, "README.md"), join(dir, "README.md"));
  for (const file of TEAM_FILES) copyFileSync(file, join(dir, file.split(/[\\/]/).at(-1) as string));
  copyFileSync(fileURLToPath(new URL("./team.test.ts", import.meta.url)), join(dir, "team.test.ts"));
  writeFileSync(join(dir, "package.json"), `${JSON.stringify({ name: "translation-team", private: true, type: "module" }, null, 2)}\n`);
  return dir;
}

/** The lines `omega hub check` prints, without the trailing blank line. */
const linesOf = (text: string) => text.trimEnd().split("\n");

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "omega-hub-tutorial-"));
  try {
    const dir = assemble(root);
    const env = { OMEGA_HUB_DIR: join(root, "hub") };
    const recorded = omega(["hub", "check", "translation-team", "--record"], root, root, env);
    console.log("$ omega hub check translation-team --record");
    for (const line of linesOf(recorded.stdout)) console.log(line);
    const manifest = JSON.parse(readFileSync(join(dir, "omega.hub.json"), "utf8"));
    writeFileSync(join(dir, "omega.hub.json"), JSON.stringify({ ...manifest, tagline: GUARANTEE }, null, 2));
    const refused = omega(["hub", "check", "translation-team"], root, root, env);
    console.log(`with the tagline "${GUARANTEE}":`);
    for (const line of linesOf(refused.stdout).filter((line) => /FAIL R7|fix: state/.test(line))) console.log(line);
    return { recorded, refused };
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
