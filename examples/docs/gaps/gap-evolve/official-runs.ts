// Production "Public benchmark suites", official runs: plan the benchmark's own runner, import the
// results two nightly runs wrote, record an execution receipt and a gate for each, then let the
// score loop pick the next action from the history and record a run-next receipt. Nothing runs a
// benchmark here: the two run directories are committed fixtures in the runner's output format.
import { privateCopy } from "../../_shared/private-copy.ts";
import {
  createTerminalBenchOfficialGateResult,
  createTerminalBenchOfficialRunExecutionReceipt,
  createTerminalBenchOfficialRunManifest,
  createTerminalBenchScoreLoopPlan,
  createTerminalBenchScoreLoopRunNextReceipt,
  importTerminalBenchOfficialRunEvidence,
  terminalBenchOfficialRunEvidenceDisposition,
  type TerminalBenchOfficialRunEvidence
} from "@omega/bench";

const RUNS = await privateCopy(new URL("./fixtures/tb-official/", import.meta.url));

export async function main() {
  const manifest = createTerminalBenchOfficialRunManifest({ // (1)
    runner: "tb", agent: "terminus", model: "openai/gpt-4o-mini",
    dataset: "terminal-bench-core==0.1.1"
  });
  console.log(`plan: ${manifest.displayCommand} (${manifest.integrity.runKind} run)`);

  const history: TerminalBenchOfficialRunEvidence[] = [];
  for (const run of ["nightly-1", "nightly-2"]) {
    const evidence = await importTerminalBenchOfficialRunEvidence({ // (2)
      runDir: `${RUNS}${run}`, manifest
    });
    const receipt = createTerminalBenchOfficialRunExecutionReceipt({ // (3)
      manifest, evidence, exitCode: 0,
      startedAt: evidence.metadata.startTime!, endedAt: evidence.metadata.endTime!
    });
    const grading = terminalBenchOfficialRunEvidenceDisposition(evidence);
    const gate = createTerminalBenchOfficialGateResult(evidence, { minAccuracy: 0.7 }); // (4)
    console.log(`${run}: accuracy ${evidence.summary.accuracy}, runner ${receipt.status}, ` +
      `grading ${grading}, gate ${gate.passed ? "pass" : `fail (${gate.reasons.join("; ")})`}`);
    history.push(evidence);
  }

  const plan = createTerminalBenchScoreLoopPlan({ // (5)
    officialEvidence: history, metric: "accuracy", requiredScore: 0.9,
    commands: { scoreLoopDispatch: "omega bench score-loop-dispatch score-loop.json" }
  });
  const { scoring, decision, taskFocus } = plan;
  console.log(`score loop: ${plan.history.latestTrend} ${scoring.previousScore} -> ` +
    `${scoring.latestScore} (target 0.9), next action: ${decision.action}`);
  console.log(`  newly passing ${taskFocus.newlyResolvedTaskIds.join(", ")}; ` +
    `failing twice ${taskFocus.recurrentUnresolvedTaskIds.join(", ")}`);
  for (const blocker of decision.blockers) console.log(`  blocker: ${blocker}`);

  const command = plan.commands.decisionCommand;
  for (const executed of [false, true]) {
    const next = createTerminalBenchScoreLoopRunNextReceipt({ // (6)
      scoreLoopPlan: plan,
      requiredAction: "repair", requiredActionPassed: decision.action === "repair",
      commandAvailable: command !== undefined, ...(command ? { decisionCommand: command } : {}),
      executionMode: executed ? "execute" : "dry-run", executed,
      ...(executed ? { exitCode: 0, stdout: "dispatched 4 repair tasks\n" } : {})
    });
    const output = next.execution.stdout;
    console.log(`run-next ${next.execution.mode}: ${next.execution.status}` +
      (output ? `, stdout kept as a ${output.byteCount}-byte hash` : `, ${next.decision.command}`));
  }
  return { manifest, history, plan };
}

if (process.argv[1] === import.meta.filename) await main();
