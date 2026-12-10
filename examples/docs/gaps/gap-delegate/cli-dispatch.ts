// The command behind the dispatch-plan output block: it runs `omega delegated-work dispatch-plan`
// from the built checkout on sprint.dispatch.json in a scratch directory (so the stores it writes
// stay out of the repository), then again with the overlapping lane removed. From the repository
// root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/gaps/gap-delegate/cli-dispatch.ts
import { spawnSync } from "node:child_process";
import { mkdtempSync, readFileSync, realpathSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
export const PLAN = fileURLToPath(new URL("./sprint.dispatch.json", import.meta.url));

export function omega(cwd: string, ...args: string[]) {
  const env = Object.fromEntries(Object.entries(process.env)
    .filter(([key]) => !/^(OMEGA_(?!STORE_KEY$)|OTEL_|GIT_)/.test(key)));
  return spawnSync(process.execPath, [CLI, ...args], {
    cwd,
    encoding: "utf8",
    env: { ...env, HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NODE_NO_WARNINGS: "1" }
  });
}

export async function main() {
  const dir = realpathSync(mkdtempSync(join(tmpdir(), "omega-dispatch-cli-")));
  const plan = JSON.parse(readFileSync(PLAN, "utf8")) as { workItems: unknown[] };
  writeFileSync(join(dir, "sprint.dispatch.json"), JSON.stringify(plan));
  const three = omega(dir, "delegated-work", "dispatch-plan", "sprint.dispatch.json");
  console.log(`three lanes: exit ${three.status}`);
  console.log(`  ${three.stderr.trim()}`);

  plan.workItems = plan.workItems.slice(0, 2);
  writeFileSync(join(dir, "two-lanes.dispatch.json"), JSON.stringify(plan));
  const two = omega(dir, "delegated-work", "dispatch-plan", "two-lanes.dispatch.json");
  console.log(`two lanes: exit ${two.status}`);
  for (const line of two.stdout.split("\n").filter((text) => /^(Dispatched|- )/.test(text))) {
    console.log(`  ${line}`);
  }
  return { dir, three, two };
}

if (process.argv[1] === import.meta.filename) await main();
