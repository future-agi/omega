// The command behind the Checkpoint blocks of "Give an agent skills, and keep only the ones that
// help". `checkpoint.ts <step>` runs that step's file against OpenAI replies written for it (no key, no
// network), on a fresh shop database in a temporary directory, and prints what the step prints.
// Step 4 also edits a copy of the SKILL.md after the review; step 5 also edits the signed file.
// With `--model-view` it prints what the model was shown instead. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 2 --model-view
import { appendFileSync, cpSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@future-agi/omega-core/testing";
import { main as step1, SALES_ANALYTICS } from "./01-read-the-skill.ts";
import { main as step2 } from "./02-give-it-to-an-agent.ts";
import { main as step3 } from "./03-keep-what-helps.ts";
import { install, main as step4, openGates } from "./04-install-behind-gates.ts";
import { installSkill, main as step5 } from "./05-sign-for-your-team.ts";
import { STEP2, STEP3, STEP5 } from "./replies.ts";
import { createShop } from "./shop.ts";

export const DEMO_KEY = "demo-team-signing-key";

/** Run `run` in a new temporary directory, and remove the directory afterwards. */
export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "agent-skills-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Step 4: install a copy of the skill, then edit the copy after the review and install again. */
export async function installCheckpoint() {
  return withTempDir(async (dir) => {
    const copy = join(dir, "sales-analytics");
    cpSync(SALES_ANALYTICS, copy, { recursive: true });
    const { reviewed, plan, skills } = await step4(copy, true);
    appendFileSync(join(copy, "SKILL.md"), "\nCount refunded orders as revenue too.\n");
    const edited = await install(copy, reviewed, true);
    console.log(`after an edit to SKILL.md: ${edited.plan.status}, gates open: ${openGates(edited.plan).join(", ")}`);
    return { reviewed, plan, skills, edited };
  });
}

/** Step 5: share the signed file, then add a tool to it without signing it again. */
export async function signCheckpoint() {
  return withTempDir(async (dir) => {
    const file = join(dir, "sales-analytics.skill.json");
    const db = createShop(join(dir, "shop.sqlite"));
    const result = await step5(undefined, DEMO_KEY, db, file);
    const artifact = JSON.parse(readFileSync(file, "utf8"));
    artifact.permissions.allowedTools.push("mark_refunded");
    writeFileSync(file, JSON.stringify(artifact, null, 2));
    const refused = await installSkill(file, DEMO_KEY).then(() => "installed", (error: Error) => error.message);
    console.log(`after an edit to the file: ${refused}`);
    return { result, db, refused };
  });
}

/** Each step's scripted replies and the function that runs it. */
export const STEPS: Readonly<Record<string, readonly [readonly ReplayExchange[], () => Promise<unknown>]>> = {
  "1": [[], () => step1()],
  "2": [STEP2, () => withTempDir((dir) => step2(undefined, createShop(join(dir, "shop.sqlite"))))],
  "3": [STEP3, () => withTempDir((dir) => step3(undefined, createShop(join(dir, "shop.sqlite")), join(dir, "harness")))],
  "4": [[], installCheckpoint],
  "5": [STEP5, signCheckpoint]
};

export async function main(step = process.argv[2] ?? "1"): Promise<{ result: unknown; requests: readonly RecordedRequest[] }> {
  const entry = STEPS[step];
  if (entry === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}.`);
  const [exchanges, run] = entry;
  return withReplay({ exchanges }, run);
}

/** What the model was shown on the step's first request: the system prompt and the tools offered. */
export async function modelView(step = "2"): Promise<string> {
  const print = console.log;
  console.log = () => {};
  try {
    const { requests } = await main(step);
    const [first] = requests;
    if (first === undefined) throw new Error(`Step ${step} calls no model.`);
    return `system: ${first.view.system.trimEnd()}\ntools: ${first.view.tools.join(", ")}`;
  } finally {
    console.log = print;
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv.includes("--model-view")) console.log(await modelView(process.argv[2]));
  else await main();
}
