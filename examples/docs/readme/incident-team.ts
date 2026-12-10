// README flagship: a team of agents investigates an incident. A check you write rejects the team's
// first answer, so the tree grows a helper team and tells it why. The result comes back only when
// your check passes, on the helper's answer and again on the merged result. The tree may grow one
// level and has one deadline. Scripted models play the planner and the members
// (incident-team-replies.ts); the society tree, the role bidding, the handoffs between subtasks, the
// check and the growth are the real runtime.
import { runSocietyTree, type ModelProvider } from "@omega/core";

// The logs. Here the SRE's scripted model hands them to the team; your check reads them directly,
// so an answer cannot pass by quoting a line that is not there.
export const LOGS = [
  "14:02:10 db pool 41/100 connections in use",
  "14:04:51 deploy d-4812 set PAYMENT_TIMEOUT_MS=0",
  "14:05:02 api POST /checkout 500: payment call timed out after 0 ms",
  "14:05:03 api POST /checkout 500: payment call timed out after 0 ms",
  "14:05:40 db pool 97/100 connections in use"
];
export const FIRST_500 = LOGS.find((line) => line.includes(" 500"))!.slice(0, 8);

// Your check, not the model's: quote a real log line from before the first 500.
export async function check({ artifact }: { artifact: string }) {
  const quote = [...artifact.matchAll(/QUOTE "(.+)"/g)].at(-1)?.[1] ?? ""; // the last answer
  if (!LOGS.includes(quote)) return { ok: false, reason: `"${quote}" is not in the logs` };
  if (quote.slice(0, 8) < FIRST_500) return { ok: true };
  return { ok: false, reason: `"${quote}" is after the first 500` };
}
export const team = [
  { id: "sre", name: "SRE", capabilities: "gathers the logs and explores the incident" },
  { id: "reviewer", name: "Reviewer", capabilities: "reviews the evidence for correctness" },
  { id: "dev", name: "Developer", capabilities: "implements the fix based on the findings" }
];
export async function main(planner: ModelProvider, members: ModelProvider) {
  const goal = "Find why checkout returns 500 since 14:05";
  const budget = { steps: 6, depthRemaining: 2 }; // (1)
  const charter = { goal, successCriteria: [goal], budget, authorityScope: [] };
  return runSocietyTree(charter, team, {}, { // (2)
    verifyNode: check, maxWallClockMs: 60_000, // (3)
    runtimeOptions: { decompositionProvider: planner, workerProvider: members, maxPeerRounds: 0, roleSource: "fixed" }
  });
}
