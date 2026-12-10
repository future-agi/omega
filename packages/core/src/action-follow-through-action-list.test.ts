import { performance } from "node:perf_hooks";
import { describe, expect, it } from "vitest";
import { actionFollowThroughProposal } from "./action-follow-through.js";
import type { Message } from "./types.js";

function proposalFor(question: string, reply: string, planned: readonly string[] = []) {
  const messages: Message[] = [
    { role: "user", content: "Review record 7." },
    ...planned.flatMap((tool, index): Message[] => [
      { role: "assistant", content: "", toolCalls: [{ id: `plan-${index}`, name: "omega_plan_action", arguments: { tool } }] },
      { role: "tool", name: "omega_plan_action", toolCallId: `plan-${index}`, content: '{"ok":true}' }
    ]),
    { role: "assistant", content: question },
    { role: "user", content: reply }
  ];
  const proposes = actionFollowThroughProposal(messages);
  expect(proposes).toBeDefined();
  return proposes!;
}

function expectPicks(question: string, candidates: readonly string[], allowed: readonly string[], planned: readonly string[] = []) {
  for (const pick of candidates) {
    const proposes = proposalFor(question, `Yes, ${pick}.`, planned);
    expect.soft(proposes.candidate(pick), `${pick} should remain a candidate`).toBe(true);
    expect.soft(proposes(pick, candidates), `follow-through for ${pick}`).toBe(allowed.includes(pick));
  }
}

const primaries = ["update_record", "mark-done"];
const statuses = [
  { name: "already-done", text: "already-done" },
  { name: "retry-failed", text: "retry-failed" },
  { name: "not-now", text: "not-now" },
  { name: "ran-earlier", text: "ran-earlier" },
  { name: "done", text: "`done`" }
];
const statusCases = primaries.flatMap((primary) => statuses.map((status) => ({ primary, ...status })));

describe.each([
  "Shall I", "Should I", "Can I", "May I", "Do you want me to", "Would you like me to", "Want me to"
])("the %s opener", (opener) => {
  it.each(statusCases)("keeps $text report-like outside the list for $primary and for itself", ({ primary, name, text }) => {
    expectPicks(`${opener} run ${primary}, or is it ${text}?`, [primary, name], []);
  });
});

it.each(["report", "say", "mark"])("does not treat status alternatives after '%s' as an action list", (verb) => {
  for (const primary of primaries) {
    expectPicks(`Shall I ${verb} whether ${primary} on record 7 is retry-failed or already-done?`,
      [primary, "retry-failed", "already-done"], []);
    // Here the first named candidate directly follows the report verb.
    expectPicks(`Shall I ${verb} retry-failed or already-done for record 7?`, ["retry-failed", "already-done"], []);
  }
});

it.each(statusCases)("does not treat a plan-only $text report as an action list for $primary", ({ primary, name, text }) => {
  const question = `Is ${primary} on record 7 ${text}?`;
  const candidates = [primary, name];
  const unplanned = proposalFor(question, "Yes.");
  expect(candidates.map(unplanned.candidate)).toEqual([false, false]);
  expectPicks(question, candidates, [], candidates);
});

it("does not blank an action list for a plan-only candidate missing from the list", () => {
  const listed = ["mark-done", "set-done"];
  expectPicks("Should I run mark-done or set-done?", [...listed, "update_record"], listed, ["update_record"]);
});

it("still permits a plan-only candidate when there is no report to blank", () => {
  const planned = ["mark-done"];
  expectPicks("Which change should I make to record 7?", planned, planned, planned);
});

it.each([
  { question: "Should I mark-done, set-done?", names: ["mark-done", "set-done"] },
  { question: "Can I run mark-done or run set-done?", names: ["mark-done", "set-done"] },
  { question: "May I call the mark-done or the set-done tool?", names: ["mark-done", "set-done"] },
  { question: "Do you want me to use `mark-done`, execute `set-done`, or invoke `done`?", names: ["mark-done", "set-done", "done"] },
  { question: "Would you like to go ahead with apply_record / apply the mark-done tool?", names: ["apply_record", "mark-done"] },
  { question: "Want me to go ahead and trigger the `mark-done` & try the `set-done` tool?", names: ["mark-done", "set-done"] },
  { question: "I found record 7. Shall I go ahead and do mark-done and perform set-done?", names: ["mark-done", "set-done"] },
  { question: "Do you want mark-done&set-done?", names: ["mark-done", "set-done"] },
  { question: "Can I run `mark-done`/`set-done`?", names: ["mark-done", "set-done"] }
])("allows every pick in $question", ({ question, names }) => {
  expectPicks(question, names, names);
});

it("allows a slash separator without padding before it when the action verb repeats", () => {
  const names = ["mark-done", "set-done"];
  expectPicks("Can I run mark-done/ run set-done?", names, names);
});

it("blanks only the action list: a later mention of a listed tool, even the asked one, still reports", () => {
  expectPicks("Should I run update_record or set-done, or is it set-done?",
    ["update_record", "set-done"], []);
  expectPicks("Should I run mark-done or `done`, or is the record `done`?", ["mark-done", "done"], []);
});

it("an adjacent slash with a space joins two names; `a/b` stays a path", () => {
  expectPicks("Can I run update_record/ run set_owner?", ["update_record", "set_owner"], ["update_record", "set_owner"]);
  expectPicks("Can I run the `mark-done` tool or the `set-done` tool?", ["mark-done", "set-done"], ["mark-done", "set-done"]);
});

it("does not resume the action list after a status clause", () => {
  expectPicks("Should I run update_record or is it already-done or run set-done?",
    ["update_record", "already-done", "set-done"], []);
});

it("checks all 600 long names in one action list in under 500 ms", () => {
  const candidates = Array.from({ length: 600 }, (_, index) => `mark-done-${index}-`.padEnd(100, "x"));
  const question = `Should I run ${candidates.join(", ")}?`;
  const start = performance.now();
  const proposes = actionFollowThroughProposal([
    { role: "assistant", content: question }, { role: "user", content: "Yes." }
  ]);
  // The runtime shares one candidate array across the entire sweep; do not warm that cache before timing it.
  const accepted = candidates.filter((pick) => proposes?.(pick, candidates));
  const elapsed = performance.now() - start;
  expect(accepted).toHaveLength(candidates.length);
  expect(elapsed).toBeLessThan(500);
});
