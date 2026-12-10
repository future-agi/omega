// Orchestration "Society formation and evolution", complex example: a society that forms itself.
// Candidates bid for roles and the best bid wins each one; three generations of work are scored,
// and each evolution proposal moves a task to the member who did it well; a specialist is admitted
// only when its duty check passes when it is run, and a second one whose check fails is refused.
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  InMemorySpecialistRegistry, LocalSandbox, admitSpecialist, createFakeBiddingModel,
  createPromotionLedger, evolveSociety, formSocietyWithModel, seedSociety, societyFitness,
  type MemberRoundOutcome, type PromotionLedger, type Society, type SocietyMember,
  type SpecialistRegistry
} from "@omega/core";

const CAN: Record<string, readonly string[]> = { // (1)
  ana: ["profile"], ben: ["caching"], cy: ["fix-query"], dee: ["load-test"]
};
const member = (id: string, taskTypes: readonly string[]): SocietyMember => ({
  id, name: id, role: "member", capabilities: taskTypes.join(" "), taskTypes
});

export async function main() {
  const formed = await formSocietyWithModel({ // (2)
    goal: "Keep checkout p95 latency under 300 ms",
    candidates: ["ana", "ben", "cy"].map((id) => ({ id, name: id, capabilities: CAN[id]!.join() })),
    roles: [
      { name: "profile", description: "find where the time goes" },
      { name: "fix-query", description: "fix the slow queries" },
      { name: "load-test", description: "prove p95 under load" }
    ],
    model: createFakeBiddingModel({
      scores: {
        "profile::ana": 92, "fix-query::ben": 71, "fix-query::cy": 65, "load-test::ben": 64
      },
      defaultScore: 10
    }),
    planId: "checkout-latency", createdAt: "2026-09-27T09:00:00.000Z"
  });
  const roles = formed.plan.assignments.map((a) => `${a.roleName}=${a.candidateId}`).join(", ");
  console.log(`formed by ${formed.bidsReturned} bids: ${roles}`);

  const workflow = formed.plan.assignments
    .map((a, i) => ({ step: i + 1, memberId: a.candidateId, task: a.roleName }));
  let society: Society = seedSociety(formed.plan.goal, [
    member("ana", ["profile"]), member("ben", ["fix-query", "load-test", "caching"]),
    member("cy", ["fix-query"])
  ], workflow, { societyId: "checkout-latency", seededAt: "2026-09-27T09:00:00.000Z" });

  const tryout = (id: string, task: string): MemberRoundOutcome => // (3)
    ({ memberId: id, taskType: task, succeeded: CAN[id]?.includes(task) ?? false });
  const trials: Record<number, MemberRoundOutcome[]> = { // (4)
    1: [tryout("cy", "fix-query")], 2: [tryout("dee", "load-test")], 3: []
  };
  const ledger = createPromotionLedger(() => "2026-09-28T09:00:00.000Z");
  const registry = new InMemorySpecialistRegistry();
  const fitness: number[] = [];
  for (const generation of [1, 2, 3]) {
    const assigned = society.workflow.map((step) => tryout(step.memberId, step.task));
    fitness.push(societyFitness(society, assigned).fitness); // (5)
    const proposal = evolveSociety(society, [...assigned, ...trials[generation]!], {
      at: `2026-09-2${7 + generation}T09:00:00.000Z`
    });
    const moves = proposal.roleOptimization.reassignments; // (6)
    const said = moves.map((m) => `${m.taskType} ${m.fromAgentId} -> ${m.toAgentId}`).join(", ");
    const flag = proposal.specializationMemberId ?? "none";
    console.log(`generation ${generation}: fitness ${fitness.at(-1)}; ` +
      `moves: ${said || "none"}; weakest: ${flag}`);
    society = {
      ...society,
      workflow: society.workflow.map((step) => {
        const move = moves.find((m) => m.taskType === step.task);
        return move ? { ...step, memberId: move.toAgentId } : step;
      })
    };
    if (generation === 1) {
      society = { ...society, members: [...society.members, ...await hire(ledger, registry)] };
    }
  }
  return { formed, society, fitness, ledger, registry };
}

async function hire(ledger: PromotionLedger, registry: SpecialistRegistry) { // (7)
  const root = mkdtempSync(join(tmpdir(), "omega-specialists-"));
  writeFileSync(join(root, "dee-report.json"), JSON.stringify({ p95: 240 }));
  writeFileSync(join(root, "eve-report.json"), JSON.stringify({ p95: 420 }));
  const sandbox = new LocalSandbox({ mode: "local", root });
  const execute = async (script: string) => {
    const ran = await sandbox.run({ command: "node", args: ["-e", script] });
    return { exitCode: ran.exitCode, stdout: ran.stdout, stderr: ran.stderr, timedOut: false };
  };
  const p95Check = (who: string) =>
    `process.exit(require("./${who}-report.json").p95 < 300 ? 0 : 1)`;
  const hired: SocietyMember[] = [];
  for (const who of ["dee", "eve"]) {
    const result = await admitSpecialist({
      id: who, role: "load-test", duty: "prove p95 under 300 ms at 200 rps",
      spawnedByAgentId: "ben", memoryView: "scope:society/checkout", toolGrants: ["k6"],
      proofChecks: [{ id: "p95-under-300", command: p95Check(who) }]
    }, { ledger, execute, registry });
    console.log(`specialist ${who}: ${result.admitted ? "admitted" : "refused"}, ` +
      `decision ${result.decision?.decision}`);
    if (result.admitted) hired.push(member(who, ["load-test"]));
  }
  return hired;
}

if (process.argv[1] === import.meta.filename) await main();
