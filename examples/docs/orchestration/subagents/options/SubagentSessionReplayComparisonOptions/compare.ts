// SubagentSessionReplayOptions (generatedAt, previewChars) and
// SubagentSessionReplayComparisonOptions (generatedAt, maxDurationRegressionMs,
// maxTranscriptByteGrowth, requireSameProfile, metadata). Three finished sessions, replayed and
// compared.
import { rmSync } from "node:fs";
import {
  compareSubagentSessionReplays,
  createShellSubagentProfile,
  createSubagentSessionReplay,
  SubagentSupervisor
} from "@omega/core";
import { node, workspace } from "../workspace.ts";

export async function main() {
  const { root, sandbox } = workspace();
  const supervisor = new SubagentSupervisor();
  const session = async (id: string, script: string) =>
    supervisor.wait((await supervisor.start({ task: `Review PR 512 with ${id}`, profile:
      createShellSubagentProfile({ id, ...node(script) }), sandbox })).id);
  const short = await session("reviewer", "console.log('approved')");
  const long = await session("reviewer", "console.log('x'.repeat(2000))");
  const other = await session("reviewer-v2", "console.log('approved')");
  rmSync(root, { recursive: true, force: true });

  const at = "2026-09-25T09:00:00.000Z";
  const replay = (record: typeof short) =>
    createSubagentSessionReplay(record, { generatedAt: at, previewChars: 10 }); // (1)
  const tolerant = { maxDurationRegressionMs: 60_000 }; // (2)
  const capped = { ...tolerant, maxTranscriptByteGrowth: 1_000 }; // (3)
  const strict = { ...tolerant, requireSameProfile: true }; // (4)
  const compare = (baseline: typeof short, candidate: typeof short, options: object) =>
    compareSubagentSessionReplays(replay(baseline), replay(candidate), options);
  const verdict = (comparison: ReturnType<typeof compareSubagentSessionReplays>) =>
    `passed=${comparison.passed} regressed=${comparison.regressed} ` +
    `[${comparison.changes.filter((c) => c.severity !== "info").map((c) => c.code).join(", ")}]`;
  return {
    replayPreview: replay(long).transcript.stdoutPreview,
    replayGeneratedAt: replay(long).generatedAt,
    growthDefault: verdict(compare(short, long, tolerant)),
    growthCapped: verdict(compare(short, long, capped)),
    otherProfile: verdict(compare(short, other, tolerant)),
    sameProfileRequired: verdict(compare(short, other, strict)),
    stamped: (({ generatedAt, metadata }) => ({ generatedAt, metadata }))(
      compare(short, short, { ...tolerant, generatedAt: at, metadata: { pr: 512 } }))
  };
}

if (process.argv[1] === import.meta.filename) console.log(JSON.stringify(await main(), null, 2));
