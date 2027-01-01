// The command behind the tutorial's Checkpoint blocks. `checkpoint.ts <step>` runs that step in a
// temporary directory, with the release writer's replies recorded, and prints what the step prints.
// Run ids are replaced by <run-1>, <run-2> in order, so the output is the same on every run. Step 3
// and `all` start a child process that approves a release and is killed while it publishes.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { spawn } from "node:child_process";
import { mkdtempSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { tool, type JsonObject } from "@future-agi/omega-core";
import { MODELS } from "../../_shared/models.ts";
import { type RecordedRequest, type ReplayExchange, replyExchange, withReplay } from "@future-agi/omega-core/testing";
import { main as step1, readEffects, releaseTools, type Release } from "./01-draft-and-wait.ts";
import { main as step2, runStore, startRelease } from "./02-decide-later.ts";
import { decide, recover } from "./03-survive-a-crash.ts";
import { main as step4 } from "./04-run-nightly.ts";

const THIS_FILE = fileURLToPath(import.meta.url);

/** The release writer's notes for a release: what the recorded model reply says. */
export const notesFor = (release: Release) =>
  [`Release ${release.version}`, ...release.changes.map((change) => `- ${change}`)].join("\n");

/** One recorded draft: the request must carry the version, the reply is the notes. */
export function draftExchange(release: Release, id = "01"): ReplayExchange {
  return replyExchange(MODELS.openai, { id, text: notesFor(release) }, {
    tools: [],
    userIncludes: [`Version ${release.version}. Changes:`]
  });
}

export const RELEASE_2_4: Release = {
  version: "2.4.0",
  changes: ["Faster cold start", "Fixes the login redirect loop"]
};
export const RELEASE_2_5: Release = { version: "2.5.0", changes: ["Drops Node 20"] };
export const NIGHTLY: Release = {
  version: "nightly-2026-09-25",
  changes: ["Adds CSV export", "Fixes the date picker on Safari"]
};
export const LAST_NIGHT = "2026-09-24T02:00:00.000Z";
export const TICKS = ["2026-09-25T01:45:00Z", "2026-09-25T02:00:07Z", "2026-09-25T02:15:00Z"];

/** The release tools, except that publish_package records its upload and then never returns. */
export function hangingPublishTools(dir: string) {
  return releaseTools(dir).map((definition) =>
    definition.name !== "publish_package"
      ? definition
      : tool({
        name: definition.name,
        description: definition.description,
        inputSchema: definition.inputSchema,
        execute: async (input: { version: string }, context) => {
          await definition.execute(input, context);
          return new Promise<JsonObject>(() => setInterval(() => {}, 1_000));
        }
      })
  );
}

/** Approve `runId` in a child process, and kill it with SIGKILL once it has started publishing. */
export async function approveAndCrash(dir: string, runId: string) {
  const child = spawn(process.execPath, ["--import", "tsx", THIS_FILE, "--crash-child", dir, runId], {
    stdio: "ignore"
  });
  const exited = new Promise<NodeJS.Signals | null>((resolve) => child.once("exit", (_code, signal) => resolve(signal)));
  for (const started = Date.now(); !readEffects(dir).some((effect) => effect.op === "publish"); ) {
    if (child.exitCode !== null || Date.now() - started > 30_000) throw new Error("the child never reached publish_package");
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  child.kill("SIGKILL");
  return exited;
}

export function savedProgress(dir: string, runId: string) {
  return JSON.parse(readFileSync(join(dir, "in-progress", `${runId}.json`), "utf8")) as {
    checkpoint: { phase: string; superstep: number; nextNodeIds: string[] };
  };
}

const effectsLine = (dir: string) => `effects: ${readEffects(dir).map((e) => `${e.op} ${e.version}`).join(", ")}`;

async function crashStory(dir: string, print: (line: string) => void) {
  const { result: record } = await withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () =>
    startRelease(dir, RELEASE_2_4));
  const signal = await approveAndCrash(dir, record.id);
  print(`approve: the process was killed by ${signal} while publish_package ran`);
  const { checkpoint } = savedProgress(dir, record.id);
  print(`saved: ${checkpoint.phase} ${checkpoint.superstep}, next: ${checkpoint.nextNodeIds.join(", ")}`);
  const [recovered] = await recover(dir);
  const after = recovered!.run.steps.filter((step) => step.superstep > checkpoint.superstep);
  print(`recover: ${recovered!.status}; ran again: ${after.map((step) => step.nodeId).join(", ")}`);
  const publish = after.find((step) => step.nodeId === "publish")?.output as { content: JsonObject };
  print(`publish_package on recovery: repeated=${publish.content.repeated === true}`);
  print(effectsLine(dir));
}

async function nightlyStory(dir: string, print: (line: string) => void) {
  writeFileSync(join(dir, "schedule.json"), JSON.stringify({
    scheduleId: "nightly-release", taskId: "release", cadence: "daily", lastRunAt: LAST_NIGHT
  }));
  writeFileSync(join(dir, "changes.json"), JSON.stringify(NIGHTLY.changes));
  const replies = { exchanges: [draftExchange(NIGHTLY)] };
  await withReplay(replies, async () => {
    for (const now of TICKS) await step4(dir, ["tick", now]);
  });
  await step4(dir, ["pending"]);
  print(`schedule.json lastRunAt: ${JSON.parse(readFileSync(join(dir, "schedule.json"), "utf8")).lastRunAt}`);
}

async function wholeStory(dir: string, print: (line: string) => void) {
  writeFileSync(join(dir, "schedule.json"), JSON.stringify({
    scheduleId: "nightly-release", taskId: "release", cadence: "daily", lastRunAt: LAST_NIGHT
  }));
  writeFileSync(join(dir, "changes.json"), JSON.stringify(NIGHTLY.changes));
  print(`$ tick ${TICKS[1]}`);
  await withReplay({ exchanges: [draftExchange(NIGHTLY)] }, () => step4(dir, ["tick", TICKS[1]!]));
  print("$ pending");
  await step4(dir, ["pending"]);
  const [record] = await runStore(dir).list("waiting");
  print(`$ approve ${record!.id} Notes match.`);
  const signal = await approveAndCrash(dir, record!.id);
  print(`(the process is killed by ${signal} while publish_package runs)`);
  print("$ recover");
  await step4(dir, ["recover"]);
  print(effectsLine(dir));
}

export interface StepRun {
  readonly printed: string[];
  readonly requests: readonly RecordedRequest[];
  readonly dir: string;
  cleanup(): void;
}

/** Run one step in a fresh temporary directory; the directory is kept until `cleanup()`. */
export async function runStep(step: string): Promise<StepRun> {
  const stories: Record<string, (dir: string, print: (line: string) => void) => Promise<unknown>> = {
    "1": (dir) => withReplay({ exchanges: [draftExchange(RELEASE_2_4)] }, () => step1(dir)),
    "2": (dir) => withReplay({
      exchanges: [draftExchange(RELEASE_2_4), draftExchange(RELEASE_2_5, "02")]
    }, () => step2(dir)),
    "3": crashStory,
    "4": nightlyStory,
    all: wholeStory
  };
  const story = stories[step];
  if (story === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(stories).join(", ")}.`);
  const dir = mkdtempSync(join(tmpdir(), "omega-approval-workflow-"));
  const lines: string[] = [];
  const log = console.log;
  console.log = (...args: unknown[]) => { lines.push(...args.join(" ").split("\n")); };
  try {
    const outcome = await story(dir, (line) => lines.push(line));
    const requests = (outcome as { requests?: readonly RecordedRequest[] } | undefined)?.requests ?? [];
    const ids = new Map<string, string>();
    const printed = lines.map((line) => line.replace(/workflow_run_[\w-]+/g, (id) => {
      if (!ids.has(id)) ids.set(id, `<run-${ids.size + 1}>`);
      return ids.get(id)!;
    }));
    return { printed, requests, dir, cleanup: () => rmSync(dir, { recursive: true, force: true }) };
  } catch (error) {
    rmSync(dir, { recursive: true, force: true });
    throw error;
  } finally {
    console.log = log;
  }
}

export async function main(step = process.argv[2] ?? "1") {
  const run = await runStep(step);
  run.cleanup();
  for (const line of run.printed) console.log(line);
  return run;
}

if (process.argv[2] === "--crash-child") {
  const [dir, runId] = process.argv.slice(3);
  await decide(dir!, runId!, { approved: true, reason: "Notes match." }, hangingPublishTools(dir!));
} else if (process.argv[1] === import.meta.filename) {
  await main();
}
