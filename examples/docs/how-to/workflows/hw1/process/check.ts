// The check on "Recover a crashed process". A child process boots the harness, runs the report writer
// on a recorded model reply, and is killed with SIGKILL while the report is being published. This
// process boots the harness on the same directory, recovers, and finishes the report without a model
// call; then one more boot reads the process table back. From the repository root:
//   node --import tsx --import ./examples/docs/_shared/preload.ts <this file>
import { readdirSync, rmSync } from "node:fs";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import type { AgentProcessRecord } from "@omega/core";
import { MODELS } from "../../../../_shared/models.ts";
import { type ReplayFixture, replyExchange, withReplay } from "@omega/core/testing";
import { killWhen, spawnTs, tempDir } from "../plumbing.ts";
import { bootHarness, finishReport, reportWriter } from "./report.ts";
import { published, useServiceLog } from "./services.ts";

export const REPORT = "Closed 39 of 42 new tickets; 1 incident.";

/** The reporter's one reply, made by the process that is then killed. */
export const fixture: ReplayFixture = {
  exchanges: [
    replyExchange(MODELS.openai, { id: "01", text: REPORT, usage: { input: 180, output: 24 } }, {
      system: "Write a one-line support status report from the metrics.",
      userIncludes: ['Metrics: {"opened":42,"closed":39,"incidents":1}']
    })
  ]
};

export const serviceLog = (root: string) => join(root, "published.jsonl");

/** Run the report writer in a child process and kill it while the report is being published. */
export async function crashWhilePublishing(root: string) {
  const child = spawnTs(fileURLToPath(import.meta.url), ["--child", root], root);
  return killWhen(child, () => published(serviceLog(root)).length > 0, "the publish call");
}

const row = (record: AgentProcessRecord) =>
  `${record.identity.role} ${record.status}, tokens=${record.spend.tokens}`;

export async function main(): Promise<string[]> {
  const root = tempDir("omega-howto-process-");
  try {
    const crash = await crashWhilePublishing(root);
    useServiceLog(serviceLog(root));

    const harness = await bootHarness(root); // the next boot, on the same directory
    const atBoot = harness.os.processes.listProcesses().map(row);
    const { orphans, rerun } = await finishReport(harness);
    await harness.stop();

    const again = await bootHarness(root);
    const table = again.os.processes.listProcesses().map(row);
    await again.stop();
    const workspaces = readdirSync(join(root, "sandboxes")).filter((name) => name.startsWith("omega-sbx-"));
    return [
      `crash: killed by ${crash.signal} while publishing`,
      `at boot: ${atBoot.join("; ")}`,
      `recovered: ${orphans.map((record) => `${record.identity.role} ${record.status}`).join(", ")}`,
      `rerun: ${rerun.record.status}, tokens=${rerun.record.spend.tokens}, report: ${String(rerun.value?.report)}`,
      `published: ${published(serviceLog(root)).length} times`,
      `next boot: ${table.join("; ")}`,
      `workspaces left on disk: ${workspaces.length}`
    ];
  } finally {
    rmSync(root, { recursive: true, force: true });
  }
}

if (process.argv[1] === import.meta.filename) {
  if (process.argv[2] === "--child") {
    const root = process.argv[3]!;
    useServiceLog(serviceLog(root), "hangs");
    const harness = await bootHarness(root);
    await withReplay(fixture, () => reportWriter(harness).start()); // never returns: publishing hangs
  } else {
    console.log((await main()).join("\n"));
  }
}
