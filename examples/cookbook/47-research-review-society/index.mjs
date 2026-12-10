/**
 * Cookbook 47: a research and review society. One member researches, another reviews the findings.
 *
 * runSociety forms a society from candidate members, takes a plan of subtasks, assigns each subtask
 * to the member whose role fits it, and runs the subtasks in dependency order. The review subtask
 * depends on the research subtask, so the reviewer runs second and is handed the researcher's
 * artifact. The result is one merged artifact, the plan the society actually ran, and who ran what.
 *
 * Keyless by default: a fixed plan and a scripted worker model. With OMEGA_LIVE_VERTEX=1 the two
 * members run on Gemini through Vertex AI: two model calls. The plan stays fixed in both modes.
 *
 *     node examples/cookbook/47-research-review-society/index.mjs
 */
import { createMockDecompositionProvider, runSociety } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, liveOrScripted } from "@omega/core/testing";

// 1. The roles the society needs, and the candidates who bid for them. With no bidding model,
//    runSociety scores each candidate by the content words its capabilities share with a role's
//    description, so name the roles yourself and describe the candidates in the same words.
export const ROLES = [
  { name: "researcher", description: "gathers facts from primary sources", required: true },
  { name: "reviewer", description: "checks claims for errors and gaps", required: true }
];
export const CANDIDATES = [
  { id: "ana", name: "Ana", capabilities: "gathers facts from primary sources" },
  { id: "cy", name: "Cy", capabilities: "checks claims for errors and gaps" }
];

// 2. The plan, fixed instead of asked from a model. Each subtask's role picks its member: explore
//    goes to the researcher, review to the reviewer. dependsOn orders them and hands the research
//    artifact to the review.
export const PLAN = [
  {
    id: "research",
    objective: "Gather three facts about how SQLite handles concurrent writers, each with its source",
    role: "explore",
    dependsOn: [],
    successCriterion: "three numbered facts, each with a source"
  },
  {
    id: "review",
    objective: "Review the research findings and mark each fact supported or unsupported by its source",
    role: "review",
    dependsOn: ["research"],
    successCriterion: "every fact marked supported or unsupported"
  }
];

// 3. The scripted worker. Every member calls the same worker model; the system prompt names the
//    subtask ("Complete subtask <id>: ..."). The reviewer's verdict is computed from the research
//    artifact it was handed, so a missing source shows up in the review.
export const RESEARCH_ARTIFACT = [
  "FACTS:",
  "1) SQLite lets one writer at a time change a database file [sqlite.org/lockingv3.html]",
  "2) In WAL mode readers keep reading while a writer commits [sqlite.org/wal.html]",
  "3) busy_timeout makes a blocked writer wait for the lock instead of failing at once [sqlite.org/c3ref/busy_timeout.html]"
].join("\n");

export function memberTurn(request) {
  const system = request.messages.find((message) => message.role === "system")?.content ?? "";
  const subtask = /Complete subtask (\S+):/.exec(system)?.[1];
  if (subtask === "research") return { content: RESEARCH_ARTIFACT };
  if (subtask === "review") {
    // The input is blocks separated by blank lines; the research artifact arrives in the block
    // that starts "Prior completed subtask artifacts:" (and again under "Shared memory recall:").
    const blocks = request.messages.find((message) => message.role === "user").content.split("\n\n");
    const handed = blocks.find((block) => block.startsWith("Prior completed subtask artifacts:")) ?? "";
    const facts = handed.split("\n").filter((line) => /^\d\) /.test(line));
    const unsupported = facts.filter((line) => !/\[[^\]]+\]$/.test(line)).map((line) => line.slice(0, 2));
    return {
      content: unsupported.length === 0
        ? `REVIEW: ${facts.length} of ${facts.length} facts supported; each cites a source.`
        : `REVIEW: ${facts.length - unsupported.length} of ${facts.length} facts supported; unsupported: ${unsupported.join(" ")}`
    };
  }
  throw new Error(`No scripted turn for: ${system.slice(0, 80)}`);
}

export function createWorker({ turns = [memberTurn, memberTurn] } = {}) {
  return liveOrScripted({ scripted: { id: "scripted-members", turns }, maxCalls: 2 });
}

// 4. Run the society. maxPeerRounds: 0 (the default) runs no peer review; one round would send each draft
//    to the other member and revise it with the reply, two more model calls per subtask. Live runs get a
//    300 s wall clock instead of 20 s.
export const GOAL = "Research how SQLite handles concurrent writers and review the findings";

export async function runResearchReview({ worker = createWorker(), plan = PLAN, maxPeerRounds = 0, onMemberEvent } = {}) {
  return runSociety(GOAL, CANDIDATES, { societyId: "sqlite-research" }, {
    roles: ROLES,
    decompositionProvider: createMockDecompositionProvider(plan),
    workerProvider: worker,
    maxPeerRounds,
    termination: { maxWallClockMs: isLive() ? 300_000 : 20_000 },
    ...(onMemberEvent !== undefined ? { onMemberEvent } : {})
  });
}

if (isMain(import.meta.url)) {
  const events = [];
  const result = await runResearchReview({ onMemberEvent: (event) => events.push(event) });
  for (const event of events) console.log(`${event.kind} ${event.subtaskId} -> ${event.memberId}`);
  for (const step of result.subtaskExecution) {
    console.log(`subtask ${step.subtaskId}: ${step.assignee} ${step.state} (attempts ${step.attempts})`);
  }
  console.log(`status: ${result.status}`);
  console.log(`merged artifact:\n${result.mergedArtifact}`);
}
