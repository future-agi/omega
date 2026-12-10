// The benchmarking page's "Self-improvement import" commands, run as written. The two lines are read
// from the page's fence, `omega` becomes the built CLI in this checkout, and they run in a scratch
// directory holding a two-generation run at runs/gen-7 (each gen_N has results.json and the agent
// file it produced). No model and no key: import and gate only read files.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { fileURLToPath } from "node:url";

const REPO = fileURLToPath(new URL("../../../../", import.meta.url));
const OMEGA = join(REPO, "packages/cli/dist/index.js");

/** The page's two commands, each as argv without the leading `omega`. */
function pageCommands(): string[][] {
  const page = readFileSync(join(REPO, "docs/public-docs/production/benchmarking.md"), "utf8");
  const fence = [...page.matchAll(/```(?:text|bash)[^\n]*\n([\s\S]*?)```/g)].map((m) => m[1]!).find((body) => body.includes("self-improvement-import"));
  assert.ok(fence !== undefined, "the page has the import and gate commands");
  const lines = fence.trim().split("\n");
  assert.equal(lines.length, 2);
  return lines.map((line) => {
    const argv = line.trim().split(/\s+/);
    assert.equal(argv[0], "omega");
    return argv.slice(1);
  });
}

function runIn(cwd: string, finalScore: number) {
  for (const [generation, score] of [["gen_1", 0.5], ["gen_2", finalScore]] as const) {
    const dir = join(cwd, "runs", "gen-7", generation);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "results.json"), `${JSON.stringify({ score })}\n`);
    writeFileSync(join(dir, "target_agent.py"), "def solve(x):\n    return x\n");
  }
  writeFileSync(join(cwd, "runs", "gen-7", "gen_2", "improvement.md"), "tightened the explanation\n");
  const env = { ...process.env, HOME: join(cwd, "home"), NODE_NO_WARNINGS: "1", OMEGA_NO_UPDATE_CHECK: "1" };
  return pageCommands().map((argv) => {
    const child = spawnSync(process.execPath, [OMEGA, ...argv], { cwd, env, encoding: "utf8", timeout: 60_000 });
    return { argv, code: child.status, out: `${child.stdout}${child.stderr}` };
  });
}

for (const [finalScore, gateExit, verdict] of [[0.9, 0, "passed"], [0.6, 1, "failed"]] as const) {
  test(`a run whose final score is ${finalScore}: import writes the evidence, and the gate exits ${gateExit}`, () => {
    const cwd = mkdtempSync(join(tmpdir(), "omega-docs-si-gate-"));
    try {
      const [imported, gate] = runIn(cwd, finalScore);
      assert.equal(imported!.code, 0, imported!.out);
      assert.ok(existsSync(join(cwd, "si-evidence.json")), "the evidence file is written where --out says");
      const evidence = JSON.parse(readFileSync(join(cwd, "si-evidence.json"), "utf8")) as Record<string, unknown>;
      assert.ok(JSON.stringify(evidence).includes("gen_2"), "both generations are in the evidence");
      assert.equal(gate!.code, gateExit, gate!.out);
      assert.match(gate!.out, new RegExp(`Self-improvement benchmark gate: ${verdict}`));
    } finally {
      rmSync(cwd, { recursive: true, force: true });
    }
  });
}
