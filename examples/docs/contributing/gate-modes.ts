// How the docs gates grade one page in three modes: a violation fails, a baseline entry excuses a
// violation it names, a warning never fails a pull request, and --release fails on both.
import { spawnSync } from "node:child_process";
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

const GATE = join(import.meta.dirname, "../../../scripts/check-public-docs.mjs");
const PAGE = "docs/public-docs/setup.md";

function gate(root: string, ...extra: string[]) {
  const only = ["--only", "visible-citations,prose"];
  const args = [GATE, "--root", root, "--paths", PAGE, ...only, ...extra];
  const { status, stdout } = spawnSync(process.execPath, args, { encoding: "utf8" });
  const violations = Number(/FAIL: (\d+) violation/.exec(stdout)?.[1] ?? 0);
  const warned = /^warnings \(not failing.*?\): (.*)$/m.exec(stdout)?.[1] ?? "";
  const warnings = [...warned.matchAll(/(\d+) /g)].reduce((sum, m) => sum + Number(m[1]), 0);
  return { exit: status, violations, warnings };
}

export async function main() {
  const root = mkdtempSync(join(tmpdir(), "gate-modes-"));
  try {
    mkdirSync(join(root, "src"));
    mkdirSync(join(root, "docs/public-docs"), { recursive: true });
    writeFileSync(join(root, "src/setup.ts"), "export const PORT = 8080;\n");
    writeFileSync(join(root, PAGE), [
      "# Setup",
      "<!-- page: type=meta status=ready -->",
      "",
      "The server listens on port 8080 (`src/setup.ts:1`).", // (1)
      "",
      "It is just a setting.", // (2)
      ""
    ].join("\n"));

    const noBaseline = gate(root);
    mkdirSync(join(root, "scripts/docs/gates"), { recursive: true });
    const excused = { "visible-citations/visible-citation": { "src/setup.ts:1": 1 } }; // (3)
    const baseline = { version: 1, files: { [PAGE]: excused } };
    writeFileSync(join(root, "scripts/docs/gates/baseline.json"), JSON.stringify(baseline));
    const withBaseline = gate(root);
    const release = gate(root, "--release"); // (4)

    const steps = {
      "no baseline": noBaseline,
      "with baseline": withBaseline,
      "--release": release
    };
    for (const [step, { exit, violations, warnings }] of Object.entries(steps)) {
      console.log(`${`${step}:`.padEnd(15)} exit ${exit}, ${violations} violation(s), ` +
        `${warnings} warning(s)`);
    }
    return steps;
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) await main();
