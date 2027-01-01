// The command behind the Checkpoint blocks of "Build an inbox assistant that asks before it sends".
// `checkpoint.ts <step>` runs that step's file against recorded OpenAI replies (no key, no network)
// in a new temporary directory, and prints what the step prints. Step 3 also runs the real
// `omega permissions approve` in a child process, and prints request ids as <request-id>.
// `checkpoint.ts ask [dir]` plays step 3's ask the same way in .omega/inbox-assistant (or `dir`) and
// leaves the send waiting there, with its real request id, for `omega permissions` to decide.
// From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file> 1
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { createProviderFromModel } from "@future-agi/omega-core";
import { withReplay, type RecordedRequest, type ReplayExchange } from "@future-agi/omega-core/testing";
import { main as step1 } from "./01-read-and-draft.ts";
import { main as step2 } from "./02-triage.ts";
import { main as step3, permissionStore, type reply } from "./03-ask-before-sending.ts";
import { main as step4 } from "./04-wait-for-the-reply.ts";
import { main as step5 } from "./05-every-night.ts";
import { STEP1, STEP2, STEP3_ASK, STEP3_RESUME, STEP4, STEP5 } from "./replies.ts";

const CLI = fileURLToPath(new URL("../../../../packages/cli/dist/index.js", import.meta.url));
export const CLOCK = ["2026-09-25T01:45:00.000Z", "2026-09-25T02:00:07.000Z", "2026-09-25T02:15:00.000Z"];

/** Request ids are random; the Checkpoint shows them as <request-id>. */
export const masked = (text: string) => text.replace(/perm_req_[0-9a-f-]+/g, "<request-id>");

/** Run the built `omega` CLI in `cwd`, with its own HOME, no API-key variables and no OMEGA_ ones but the store key. */
export function omega(args: readonly string[], cwd: string) {
  const env: Record<string, string> = {};
  for (const [key, value] of Object.entries(process.env)) {
    if (value !== undefined && !/^(?:OMEGA_(?!STORE_KEY$)|.*_API_KEY$)/.test(key)) env[key] = value;
  }
  Object.assign(env, { HOME: cwd, OMEGA_NO_UPDATE_CHECK: "1", NO_COLOR: "1", NODE_NO_WARNINGS: "1" });
  return spawnSync(process.execPath, [CLI, ...args], { cwd, env, encoding: "utf8", timeout: 60_000 });
}

/** Run `run` in a new temporary directory, and remove the directory afterwards. */
export async function withTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "inbox-assistant-"));
  try {
    return await run(dir);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
}

/** Run `run` with every string it logs passed through `masked`. */
async function maskIds<T>(run: () => Promise<T>): Promise<T> {
  const log = console.log;
  console.log = (...args: unknown[]) => log(...args.map((arg) => (typeof arg === "string" ? masked(arg) : arg)));
  try {
    return await run();
  } finally {
    console.log = log;
  }
}

/** Step 3 as three processes over one directory: ask, approve from the CLI, resume. */
export async function sendCheckpoint(dir: string) {
  const provider = () => createProviderFromModel("openai:gpt-6-luna");
  console.log("$ node 03-ask-before-sending.ts");
  const asked = await withReplay({ exchanges: STEP3_ASK }, () => maskIds(() => step3(provider(), dir, "ask")));
  const outcome = asked.result as Awaited<ReturnType<typeof reply>>;
  if (outcome.status !== "waiting") throw new Error("The send did not wait for approval.");

  console.log("$ omega permissions approve <request-id> --reviewer sam");
  const args = ["permissions", "approve", outcome.requestId, "--reviewer", "sam"];
  const approve = omega([...args, "--permission-store", permissionStore(dir)], dir);
  if (approve.status !== 0) throw new Error(`omega permissions approve exited ${approve.status}: ${approve.stderr}`);
  console.log(approve.stdout.split("\n").find((line) => line.startsWith("Status:")) ?? "");

  console.log("$ node 03-ask-before-sending.ts resume");
  const resumed = await withReplay({ exchanges: STEP3_RESUME }, () => maskIds(() => step3(provider(), dir, "resume")));
  return { result: { outcome, resumed: resumed.result, cli: approve }, requests: [...asked.requests, ...resumed.requests] };
}

type Replayed = { readonly result: unknown; readonly requests: readonly RecordedRequest[] };
const replayed = (exchanges: readonly ReplayExchange[], run: () => Promise<unknown>) => () =>
  withReplay({ exchanges }, run);

/** Each step's run, against its recorded replies, in a temporary directory. */
export const STEPS: Readonly<Record<string, (dir: string) => Promise<Replayed>>> = {
  "1": (dir) => replayed(STEP1, () => step1(undefined, join(dir, "mailbox.json")))(),
  "2": (dir) => replayed(STEP2, () => step2(undefined, join(dir, "mailbox.json")))(),
  "3": sendCheckpoint,
  "4": (dir) => replayed(STEP4, () => step4(undefined, dir))(),
  "5": (dir) => replayed(STEP5, () => step5(undefined, dir, CLOCK))()
};

/** Step 3's ask, keyless, in `dir`: the send waits there for a person (a new request each run). */
export async function ask(dir = ".omega/inbox-assistant"): Promise<Replayed> {
  return withReplay({ exchanges: STEP3_ASK }, () => step3(createProviderFromModel("openai:gpt-6-luna"), dir, "ask"));
}

export async function main(step = process.argv[2] ?? "1"): Promise<Replayed & { readonly dir?: string }> {
  if (step === "ask") return ask(process.argv[3]);
  const run = STEPS[step];
  if (run === undefined) throw new Error(`No tutorial step ${step}; the steps are ${Object.keys(STEPS).join(", ")}, and ask.`);
  return withTempDir(run);
}

if (process.argv[1] === import.meta.filename) await main();
