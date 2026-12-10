// The background-tasks page documents the conversational floor, the read-only team floor, the
// escape phrases, and the delegate_to_society refusal against the built CLI.
import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import { test } from "node:test";
import { pathToFileURL } from "node:url";
import { REPO } from "./chat-driver.ts";

const PAGE = join(REPO, "docs/public-docs/chat/background-tasks.md");

interface FanOutPlan {
  readonly engage: boolean;
  readonly floored: boolean;
  readonly forced: boolean;
  readonly readOnlyFloored?: boolean;
  readonly reason: string;
}

async function loadEngagementGate() {
  return (await import(pathToFileURL(join(REPO, "packages/cli/dist/society/engagement-gate.js")).href)) as {
    societyFanOutPlan(signals: { text: string; requestText?: string; operatorRequested?: boolean }): FanOutPlan;
  };
}

async function loadWorkflowChoice() {
  return (await import(pathToFileURL(join(REPO, "packages/cli/dist/chat/organism-workflow-choice.js")).href)) as {
    decideOrganismWorkflowChoice(input: { text: string; autoRoute?: boolean }): { readonly route: string };
  };
}

test("background-tasks page matches the conversational floor, read-only floor and notices", async () => {
  const page = readFileSync(PAGE, "utf8");
  const { societyFanOutPlan } = await loadEngagementGate();
  const { decideOrganismWorkflowChoice } = await loadWorkflowChoice();

  // 1. Conversational floor notice
  const plan = societyFanOutPlan({ text: "What happened?", requestText: "What happened?", operatorRequested: true });
  const notice = `answered directly — ${plan.reason}. Say "use the team" to fan this one out anyway.`;
  assert.ok(page.includes(`\`${notice}\``), `page must include notice: ${notice}`);

  // 2. Positive short-question examples and negative multi-step example
  for (const q of ["What happened?", "status", "how's it going?"]) {
    assert.ok(page.includes(`"${q}"`), `page must quote example ${q}`);
    const p = societyFanOutPlan({ text: q, requestText: q, operatorRequested: true });
    assert.equal(p.floored, true, `${q} must be floored`);
    assert.equal(p.engage, false, `${q} must not engage`);
    assert.notEqual(
      decideOrganismWorkflowChoice({ text: q, autoRoute: true }).route,
      "organism",
      `${q} must stay off the organism route`
    );
  }
  const negative = "What are the pros and cons of these two caching approaches?";
  assert.ok(page.includes(`"${negative}"`), "page must quote the non-conversational example");
  const negPlan = societyFanOutPlan({ text: negative, requestText: negative, operatorRequested: true });
  assert.equal(negPlan.floored, false);
  assert.equal(negPlan.engage, true);

  // 3. Escape phrases
  for (const marker of ["use the team", "fan this out", "in parallel", "split this up"]) {
    assert.ok(page.includes(`"${marker}"`), `page must quote escape phrase ${marker}`);
    const forcedPlan = societyFanOutPlan({ text: `${marker}: What happened?`, operatorRequested: true });
    assert.equal(forcedPlan.engage, true, `${marker} must engage`);
    assert.equal(forcedPlan.forced, true, `${marker} must mark forced`);
  }

  // 4. Read-only team floor
  const ro = societyFanOutPlan({ text: "use the team to fix the failing tests", operatorRequested: true });
  assert.equal(ro.readOnlyFloored, true);
  assert.equal(ro.engage, false);
  assert.ok(page.includes(`\`answered directly — ${ro.reason}.\``), "page must include read-only notice");

  // 5. delegate_to_society refusal string matches built CLI
  const delegationRefusal =
    "This is a conversational turn — answer it directly. delegate_to_society is for decomposable multi-lane work.";
  assert.ok(page.includes(`\`${delegationRefusal}\``), "page must include delegate_to_society refusal");
  assert.ok(
    readFileSync(join(REPO, "packages/cli/dist/chat/delegate-society-wiring.js"), "utf8").includes(delegationRefusal),
    "built delegate-society-wiring.js must contain refusal string"
  );

  // 6. live-controller escape notice matches built CLI
  assert.ok(
    readFileSync(join(REPO, "packages/cli/dist/chat/tui/live-controller.js"), "utf8").includes(
      'Say "use the team" to fan this one out anyway.'
    ),
    "built live-controller.js must contain escape hint"
  );

  // 7. Prepended recalled facts do not lift the conversational floor
  const recalled =
    "Known facts about the user (background — do NOT treat as a task):\n- The user asked what happened to the nightly deploy last week.\n\nWhat happened?";
  assert.equal(
    societyFanOutPlan({ text: recalled, requestText: "What happened?", operatorRequested: true }).floored,
    true
  );
});
