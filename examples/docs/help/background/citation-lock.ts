// The citation lock records the text a citation points at, so the docs gate fails when the cited
// line moves or changes, although the file and the line number both still exist.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GATE = join(import.meta.dirname, "../../../../scripts/check-public-docs.mjs");
const PAGE = "docs/public-docs/limits.md";

function gate(root: string, ...extra: string[]) {
  const only = ["--only", "citation,citation-lock"];
  const args = [GATE, "--root", root, "--paths", PAGE, ...only, ...extra];
  const run = spawnSync(process.execPath, args, { encoding: "utf8" });
  const verdict = /citation-lock check skipped|the locked text is (?:now at|no longer in) `[^`]+`/;
  return { exit: run.status, says: verdict.exec(run.stdout)?.[0] ?? "no violations" };
}

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "citation-lock-"));
  const code = (...lines: string[]) => writeFileSync(join(root, "src/limits.ts"), lines.join("\n"));
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "docs/public-docs"), { recursive: true });
    code("// Limits", "export const MAX_REQUESTS = 100;", "");
    writeFileSync(join(root, PAGE), [
      "# Limits",
      "",
      "A client may send 100 requests a minute.",
      "",
      "<details><summary>Source</summary>",
      "",
      "`src/limits.ts:2`", // (1)
      "",
      "</details>",
      ""
    ].join("\n"));

    const noLock = gate(root); // (2)
    const recorded = gate(root, "--update-lock"); // (3)
    code("// Limits", "// Raised in May.", "export const MAX_REQUESTS = 100;", "");
    const moved = gate(root); // (4)
    code("// Limits", "export const MAX_REQUESTS = 500;", "");
    const changed = gate(root); // (5)

    const steps = {
      "no lock yet": noLock,
      "lock recorded": recorded,
      "line inserted": moved,
      "value changed": changed
    };
    for (const [step, { exit, says }] of Object.entries(steps)) {
      console.log(`${`${step}:`.padEnd(15)} exit ${exit}, ${says}`);
    }
    return steps;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
