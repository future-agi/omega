// Showcase "An engineering team of agents": the crash and the resume, keyless. Run 1 runs in a
// child process whose reading-time engineer never gets an answer from its model. Once the other
// three subtasks are verified on disk, the parent kills the child with SIGKILL. Run 2 starts in
// this process with the same directory: the plan, the verified memory, the promotion ledger and the
// trace.
//
//   node --import tsx --import ./examples/docs/_shared/preload.ts \
//     examples/docs/showcases/engineering-team/crash-and-resume.ts
import { spawn } from "node:child_process";
import { readFileSync, rmSync } from "node:fs";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { withScriptedModel } from "./scripted.ts";
import { runTeam } from "./team.ts";
import { tempDir } from "./repo.ts";
import { report } from "./trace.ts";

/** How many results the verified memory holds, read the way a second process would read it. */
export function verifiedOnDisk(dir: string): number {
  try {
    return JSON.parse(readFileSync(join(dir, "verified.json"), "utf8")).verified.length;
  } catch {
    return 0; // not written yet, or caught halfway through a write
  }
}

/** The loader flags this process started with (tsx and the docs preload), for the child. */
function loaderArgs(): string[] {
  const args: string[] = [];
  process.execArgv.forEach((arg, index) => {
    const flag = /^--(?:import|experimental-loader|loader)(=?)/.exec(arg);
    if (flag?.[1] === "=") args.push(arg);
    else if (flag !== null) args.push(arg, process.execArgv[index + 1]!);
  });
  return args;
}

/** Run 1 in a child process, killed with SIGKILL once `verified` subtasks are on disk. */
export async function crashRun(dir: string, verified = 3) {
  const env = { ...process.env };
  delete env.OMEGA_LIVE_MODEL;
  const child = spawn(process.execPath, [...loaderArgs(), import.meta.filename, "--run-1", dir], {
    stdio: ["ignore", "ignore", "ignore", "ipc"], // the channel closes if this process dies
    env
  });
  let exit: { code: number | null; signal: NodeJS.Signals | null } | undefined;
  const exited = new Promise<void>((resolve) => child.once("exit", (code, signal) => {
    exit = { code, signal };
    resolve();
  }));
  const giveUp = Date.now() + 120_000;
  while (verifiedOnDisk(dir) < verified) {
    if (exit !== undefined) throw new Error(`run 1 exited on its own (${JSON.stringify(exit)})`);
    if (Date.now() > giveUp) {
      child.kill("SIGKILL");
      throw new Error(`run 1 did not verify ${verified} subtasks within 120 s`);
    }
    await sleep(25);
  }
  child.kill("SIGKILL");
  await exited;
  return exit!;
}

export async function main(dir = tempDir("omega-engineering-team-"), keep = false) {
  try {
    const crash = await crashRun(dir);
    const onDisk = verifiedOnDisk(dir);
    const { result: resumed, requests } = await withScriptedModel(() => runTeam({ dir, run: "2" }));
    console.log(`run 1: killed by ${crash.signal} with ${onDisk} of 4 subtasks verified on disk; ` +
      "reading-time was waiting on its model");
    console.log("run 2: resumed from what run 1 left on disk: the plan, the verified work, the " +
      "promotion ledger and the trace");
    for (const line of report(dir)) console.log(line);
    return { crash, onDisk, result: resumed.result, requests, dir };
  } finally {
    if (!keep) rmSync(dir, { recursive: true, force: true });
  }
}

if (process.argv[2] === "--run-1") {
  process.once("disconnect", () => process.exit(1)); // never outlive the process that stages it
  const dir = process.argv[3]!;
  await withScriptedModel(() => runTeam({ dir, run: "1" }), { hang: "reading-time" });
} else if (process.argv[1] === import.meta.filename) {
  await main();
}
