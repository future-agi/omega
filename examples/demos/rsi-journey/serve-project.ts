// The Studio project `omega serve` serves for the journey's serve mode (serve-mode.ts), written into a directory
// of the run's out dir. `omega serve` loads a project's entries when it starts and the runs API has no title
// field, so the project declares one entry per version, case set and case the journey runs: its id
// "v1.held-out.h-closed-keep" and its label "v1 · held-out · h-closed-keep" name the run. Every entry is the
// same workflow (serve-entry.ts); the run's input carries the version's spec, so an entry runs what the
// journey sends it.
//
//   node --import tsx examples/demos/rsi-journey/serve-project.ts <project-dir>
//
// The directory gets omega.studio.json, a copy of serve-entry.ts (Studio admits only modules inside the
// project), and a package.json whose @omega/core resolves to this checkout's packages/core through a
// node_modules link, as the project's own code would resolve it.
import { copyFileSync, existsSync, mkdirSync, rmSync, symlinkSync, writeFileSync } from "node:fs";
import { join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { FIT, HELD_OUT, type EvalCase } from "./agent.ts";
import { DAY_1, DAY_2, HELD_OUT_5 } from "./step5-cases.ts";
import { entryIdOf, titleOf, type RunName } from "./serve-mode.ts";
import { shown } from "./paths.ts";

const CORE = fileURLToPath(new URL("../../../packages/core", import.meta.url));
const ENTRY_MODULE = fileURLToPath(new URL("./serve-entry.ts", import.meta.url));

/** Every run name the journey can make, by the step that makes it (serve-mode.ts runNameOf). */
export function runNames(): RunName[] {
  const of = (version: string, set: string, cases: readonly EvalCase[]) => cases.map((c) => ({ version, set, caseId: c.id }));
  return [
    ...of("step1", "held-out", HELD_OUT),
    ...of("step1", "fit", FIT),
    ...of("step2-candidate", "held-out", HELD_OUT),
    ...of("step3", "held-out", HELD_OUT),
    ...of("step4", "held-out", HELD_OUT),
    ...of("v0", "day-1", DAY_1),
    ...of("v1", "day-2", DAY_2),
    // Step 5's gate replays: v0, the candidate that becomes v1, the candidate with no tools, the deliberately regressing one.
    ...["v0", "v1", "no-tools-candidate", "regressing-candidate"].flatMap((version) => of(version, "held-out", HELD_OUT_5))
  ];
}

export interface StudioEntry { readonly id: string; readonly kind: "workflow"; readonly module: string; readonly export: string; readonly label: string }

/** The project's omega.studio.json. */
export function manifest(): { name: string; entries: StudioEntry[] } {
  return {
    name: "rsi-journey-serve",
    entries: runNames().map((name) => ({ id: entryIdOf(name), kind: "workflow", module: "./serve-entry.ts", export: "workflow", label: titleOf(name) }))
  };
}

/** Write the project into `dir` (made fresh). Returns the directory. */
export function writeServeProject(dir: string): string {
  const root = resolve(dir);
  rmSync(root, { recursive: true, force: true });
  mkdirSync(join(root, "node_modules", "@omega"), { recursive: true });
  writeFileSync(join(root, "omega.studio.json"), `${JSON.stringify(manifest(), null, 2)}\n`);
  writeFileSync(join(root, "package.json"), `${JSON.stringify({ name: "rsi-journey-serve", private: true, type: "module", dependencies: { "@omega/core": "*" } }, null, 2)}\n`);
  copyFileSync(ENTRY_MODULE, join(root, "serve-entry.ts"));
  if (!existsSync(join(CORE, "dist"))) throw new Error(`@omega/core is not built (${shown(join(CORE, "dist"))}); run pnpm --filter "@omega/cli..." build`);
  symlinkSync(CORE, join(root, "node_modules", "@omega", "core"), "dir");
  return root;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const dir = process.argv[2];
  if (dir === undefined) {
    process.stderr.write("usage: serve-project.ts <project-dir>\n");
    process.exit(2);
  }
  const root = writeServeProject(dir);
  process.stdout.write(`serve project: ${shown(root)} (${manifest().entries.length} entries)\n`);
}
