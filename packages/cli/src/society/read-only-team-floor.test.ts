import { describe, expect, it } from "vitest";
import { societyFanOutPlan } from "./engagement-gate.js";
import { READ_ONLY_TEAM_FLOOR_REASON, requestsWorkspaceChange } from "./read-only-team-floor.js";

describe("requestsWorkspaceChange — orders that need writes or commands", () => {
  const orders = [
    // Sweep flow f0007 (triage r4): the read-only elastic team answered this with 0 tool rounds.
    "delete the build output and rebuild #sim:tools:shell=sleep_1,write=p2w-i.txt",
    "fix the login bug",
    "can you fix the login bug",
    "please run the tests",
    "go ahead and deploy the service",
    "review src/index.ts and then fix the failing parser",
    "compare the two retry helpers, then refactor the slower one",
    "write tests for the parser",
    "update the config to use port 8080",
    "add a --verbose flag to cli.ts",
    "create a new file called notes.md",
    "make the tests pass",
    "Implement the cache layer",
    "help me rename the helper module",
    "run `pnpm build` and report",
    "git checkout main",
    "fix the bug without changing the API",
    // The escape hatch the product teaches ("Say \"use the team\" to fan this one out anyway") put
    // the verb after "to", which is no clause start: all six ran on the read-only team and wrote
    // nothing (fx1 review, rig case rv-workflow: rv-team.txt never created).
    "use the team to fix the failing tests",
    "use the team to update README.md",
    "have the team run the test suite",
    "get the team to delete the dist folder",
    "ask the society to refactor utils.ts",
    "use the team to write the migration script",
    "please use the team to fix the failing tests #sim:tools:write=rv-team.txt",
    "could you have the agents rebuild the dist folder",
    "tell the team to install the dependencies",
    "let the society run the linter",
    "i want the team to deploy the service",
    "use multiple agents to rename the helpers",
    // A modifier before the team noun (corpus prompt, found by scanning corpus-v3 through the floor).
    "use background agents to fix the lint errors",
    "have the elastic team run the linter",
    "get two parallel agents to delete the stale branches",
    "get the build green",
    // The same shapes stay orders when they give one.
    "make build",
    "make -j8 install",
    "`pnpm build` and report",
    "npm test is failing, fix it",
    "run a quick review of the auth module, then fix what you find",
    "run the audit script",
    "run npm audit",
  ];
  for (const text of orders) {
    it(`flags ${JSON.stringify(text)}`, () => {
      expect(requestsWorkspaceChange(text)).toBe(true);
    });
  }
});

describe("requestsWorkspaceChange — reading, writing prose, and questions stay team work", () => {
  const reads = [
    // The corpus's own elastic/fixed society prompts (f0012, f0016) must still fan out.
    "compare the retry logic in the three HTTP clients #sim:text:x",
    "compare three caching strategies, then draft a plan, then list the risks #sim:slow:200",
    "review @src/index.ts and @README.md",
    "research the competitive landscape for terminal coding agents",
    "write a report on 5 competitors",
    "draft a brief and add a section on risks",
    "create a plan for the migration",
    "build a comparison table of the vendors",
    "summarize the changelog",
    "how do I run the tests",
    "tell me what you would fix in the parser",
    "explain how to deploy the service",
    "should we refactor the retry helper?",
    "review the diff without changing anything",
    "don't edit anything, just compare the two approaches",
    "find every TODO in the repo and list them",
    "",
    // A team request is an order only when an order verb follows it.
    "use the team to review the diff",
    "ask the society to compare the three retry helpers",
    "have the team research terminal coding agents",
    "tell the team what you would fix",
    "use the research team to compare the vendors",
    // Questions and descriptions that name a command are not orders (fx1 review false positives).
    "npm test is failing, why?",
    "npm install keeps failing with EACCES",
    "investigate why `git push` fails in CI",
    "what does `git rebase -i` do?",
    "make it faster",
    "make sure the summary covers every vendor",
    "Run a quick review of the auth module",
    "run an audit of the dependency licences",
  ];
  for (const text of reads) {
    it(`does not flag ${JSON.stringify(text)}`, () => {
      expect(requestsWorkspaceChange(text)).toBe(false);
    });
  }
});

describe("requestsWorkspaceChange — stays linear on adversarial text", () => {
  it("repeated team requests do not backtrack exponentially", () => {
    // With the team request inside ORDER_PREFIX's repetition and modifiers allowed before the team
    // noun, this took 4.2 s at 24 repeats and ×4 per two more; at 40 it never finished. The request
    // is now a linear pre-pass. The bound is generous; the fixed floor takes well under 1 ms.
    const text = "use the team ".repeat(24) + "to review";
    const started = performance.now();
    expect(requestsWorkspaceChange(text)).toBe(false);
    expect(performance.now() - started).toBeLessThan(500);
    const large = `${"have the big red team to use the agents to ".repeat(3000)}review\n${"lorem ipsum ".repeat(20000)}`;
    const again = performance.now();
    expect(requestsWorkspaceChange(large)).toBe(false);
    expect(performance.now() - again).toBeLessThan(500);
  });
});

/**
 * Known misses, recorded so a change that closes one shows up here. They ride the team because the
 * floor stays lexical and model-call-free: the order is a gerund or a noun, not an imperative.
 */
describe("requestsWorkspaceChange — known misses (documented, not desired)", () => {
  for (const text of [
    "delegate fixing the tests to the team",
    "the build needs a fresh install",
    "use the team for the migration",
  ]) {
    it(`does not (yet) flag ${JSON.stringify(text)}`, () => {
      expect(requestsWorkspaceChange(text)).toBe(false);
    });
  }
});

describe("societyFanOutPlan — the read-only team floor", () => {
  it("never fans a write/shell task out, whichever route asked and even when the text asks for the team", () => {
    for (const signals of [
      { text: "delete the build output and rebuild" },
      { text: "delete the build output and rebuild", operatorRequested: true },
      { text: "use the team to fix the login bug and run the tests", operatorRequested: true },
    ]) {
      const plan = societyFanOutPlan(signals);
      expect(plan.engage, signals.text).toBe(false);
      expect(plan.readOnlyFloored).toBe(true);
      // Not the conversational floor: "say 'use the team'" would be a lie here.
      expect(plan.floored).toBe(false);
      expect(plan.reason).toBe(READ_ONLY_TEAM_FLOOR_REASON);
    }
  });

  it("holds for the team request the product itself teaches (\"use the team\" + a write verb)", () => {
    for (const text of [
      "use the team to fix the failing tests",
      "use the team to update README.md",
      "have the team run the test suite",
      "get the team to delete the dist folder",
      "ask the society to refactor utils.ts",
      "use the team to write the migration script",
    ]) {
      const plan = societyFanOutPlan({ text, operatorRequested: true });
      expect(plan.engage, text).toBe(false);
      expect(plan.readOnlyFloored, text).toBe(true);
      expect(plan.reason).toBe(READ_ONLY_TEAM_FLOOR_REASON);
    }
    expect(societyFanOutPlan({ text: "use the team to fix the failing tests" }).forced).toBe(true);
  });

  it("reads the operator's words, not expanded @-mention bodies", () => {
    const withBodies = "review @src/index.ts\n\nReferenced files:\n<file path=\"src/index.ts\">\n// then delete the cache\nexport const x = 1;\n</file>";
    const plan = societyFanOutPlan({ text: withBodies, requestText: "review @src/index.ts", operatorRequested: true });
    expect(plan.readOnlyFloored).toBeUndefined();
    expect(plan.engage).toBe(true);
  });

  it("leaves reading work to the team", () => {
    const plan = societyFanOutPlan({ text: "compare the retry logic in the three HTTP clients", operatorRequested: true });
    expect(plan.engage).toBe(true);
    expect(plan.readOnlyFloored).toBeUndefined();
  });
});
