// Complex example for "Shared state" and "Communication evals": lessons travel mid-run. Two teams
// in one society tree move their services to a new tax API. The payments team hits a pitfall and
// posts it to the learning board and the society ledger; the search team reads it on its next step
// while both teams are still running, and the lead reads the ledger. Then the trace is scored.
import {
  SocietyLedger, createLearningBoard, createRuntimeSessionCommunicationEvalProofReceipt,
  evaluateRuntimeSessionCommunication, runAgent, runSocietyTree, type Charter, type ModelProvider, type TraceEvent
} from "@omega/core";

const CANDIDATES = [
  { id: "analyst", name: "Analyst", capabilities: "gathers information explores problem space" },
  { id: "builder", name: "Builder", capabilities: "implements solution" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews critiques correctness" }
];
const charter = (goal: string, depthRemaining: number): Charter => ({
  goal, successCriteria: [goal], budget: { steps: 4, depthRemaining },
  authorityScope: ["execute", "decompose", "delegate"]
});

/** Plans each node's goal in two steps, look then change, at no model cost: the members are the executor below. */
const planner: ModelProvider = {
  id: "look-then-change", supports: ["text"], billing: "free",
  async generate(request) {
    const goal = /Society goal: (.+)/.exec(String(request.messages.at(-1)?.content))?.[1] ?? "the goal";
    return { content: JSON.stringify({ mode: "society", subtasks: [
      { id: "subtask-1", objective: `Find what has to change for: ${goal}`, role: "explore", dependsOn: [], successCriterion: "the changes listed" },
      { id: "subtask-2", objective: `Make the change for: ${goal}`, role: "implement", dependsOn: ["subtask-1"], successCriterion: "the change made" }
    ] }) };
  }
};

/** Two teams and a lead in one society tree, sharing one board and one ledger. */
export async function runTeams(model: string) {
  const board = createLearningBoard(); // (1)
  const ledger = new SocietyLedger();
  const timeline: string[] = [];
  let nodes = 0;

  const tree = await runSocietyTree(charter("Move checkout to the new tax API", 2), CANDIDATES,
    { societyId: "tax-migration" }, {
      runId: "tax-migration-run",
      idGen: () => `node-${++nodes}`,
      initialSubSocietyCharters: [ // (2)
        charter("Team payments: switch invoices to the new tax API", 1),
        charter("Team search: switch price display to the new tax API", 1)
      ],
      runtimeOptions: {
        decompositionProvider: planner,
        maxPeerRounds: 0,
        workerExecutor: async ({ subtaskId, objective, assignee }) => { // (3)
          const team = /Team (\w+)/.exec(objective)?.[1] ?? "lead";
          const seen = board.relevant({ topic: "tax-api", excludeSource: team });
          const input = [
            objective,
            board.render({ topic: "tax-api", excludeSource: team }), // (4)
            ledger.digest({ kinds: ["failure"] })
          ].filter((part) => part !== "").join("\n\n");
          const reply = await runAgent({
            name: `${team}-${assignee}`, model,
            instructions: `You are the ${assignee} on the ${team} team. Report in one line. ` +
              "If you hit a pitfall others should avoid, add a line that starts with LESSON:."
          }, input);
          const text = String(reply.content);
          const lesson = /^LESSON: (.+)$/m.exec(text)?.[1];
          if (lesson !== undefined) { // (5)
            const point = board.post({ text: lesson, topic: "tax-api/requests", sourceTeam: team });
            ledger.append({ author: `${team}/${assignee}`, kind: "failure", content: lesson });
            timeline.push(`${team.padEnd(8)} ${subtaskId}: posted ${point.id} at ${point.clock}`);
          } else {
            const from = seen.map((point) => `: ${point.id} from ${point.sourceTeam}`).join("");
            timeline.push(`${team.padEnd(8)} ${subtaskId}: read ${seen.length} lesson(s)${from}`);
          }
          return text;
        }
      }
    });

  const teams = [...tree.rootResult.subResults.values()].map((team) => team.runResult.trace);
  const traceEvents: TraceEvent[] = [tree.trace, ...teams].flatMap((trace) => trace.events.map(
    ({ id, kind, timestamp, metadata: _metadata, ...data }) => ({ // (6)
      id, kind, timestamp, traceId: trace.id, runId: tree.runId,
      data: JSON.parse(JSON.stringify(data))
    })));
  return { tree, board, ledger, timeline, traceEvents };
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const { tree, board, ledger, timeline, traceEvents } = await runTeams(model);
  for (const line of timeline) console.log(line);
  console.log(`tree: ${tree.metrics.totalNodes} nodes, succeeded=${tree.rootResult.succeeded}`);
  const failures = ledger.read({ kind: "failure" }).map((e) => `${e.author}: ${e.content}`);
  console.log(`ledger: ${failures.join("; ")}`);
  console.log(`who knows about the tax API: ${board.expertsFor("tax-api").join(", ")}`);

  const scored = evaluateRuntimeSessionCommunication({ sessionId: tree.runId, traceEvents }); // (7)
  const receipt = createRuntimeSessionCommunicationEvalProofReceipt(scored); // (8)
  const verdict = scored.passed ? "passed" : "failed";
  console.log(`communication eval: ${verdict}, score ${scored.score.toFixed(2)}`);
  for (const judge of scored.failedJudges) console.log(`  failed ${judge.kind}: ${judge.reason}`);
  const checks = receipt.checks.length;
  console.log(`proof receipt: ${receipt.protocol}, ${receipt.status}, ${checks} checks`);
  return { tree, board, ledger, timeline, traceEvents, scored, receipt };
}

if (process.argv[1] === import.meta.filename) await main();
