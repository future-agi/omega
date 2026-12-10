// Agent definitions in Markdown, keyless: parsing, rendering, compiling, validating and loading
// are all real; nothing here runs an agent or calls a model.
import assert from "node:assert/strict";
import { test } from "node:test";
import { main as define } from "./define.ts";
import { main as floor } from "./floor.ts";
import { main as load } from "./load.ts";

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => String(call.arguments[0]));

test("a Markdown file parses, compiles to a valid managed spec, and round-trips", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { definition, spec } = await define();
  assert.deepEqual(printed(log), [
    "support-triage: 3 tools, model anthropic:claude-sonnet-4-6",
    "kept unknown keys: owner-team",
    "purpose: Reads new support tickets, labels them, and drafts a first reply for review.",
    "memory: workspace/support-desk",
    "approvals: require_approval by lead@example.com",
    "budget: $0.5 a task, $40 a month",
    "schedule: */15 * * * *, channel support-inbox",
    "model route: anthropic:claude-sonnet-4-6",
    "round trip is stable: true"
  ]);
  assert.match(spec.instructions ?? "", /^You triage support tickets\./, "the body is the instructions");
  assert.deepEqual(spec.allowedTools, ["read_ticket", "label_ticket", "draft_reply"]);
  assert.deepEqual(spec.allowedSkills, ["support-triage"]);
  assert.deepEqual(spec.sandboxPolicy.envPassthrough, ["TICKETS_API_URL"]);
  assert.equal(spec.budget?.perTask?.maxWallMs, 120000);
  assert.equal(spec.ownerId, "ana");
  assert.equal(spec.metadata?.["owner-team"], "customer-experience", "unknown keys reach the spec metadata");
  assert.equal(definition.metadata.source, "file");
});

test("loading a directory: each bad file is skipped with its code, the good one loads", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const { definitions, errors } = await load();
  assert.deepEqual(printed(log), [
    "loaded  support-triage.md: support-triage",
    "skipped loose-approvals.md: approvals_floor_violation",
    "skipped tabbed.md: malformed_yaml (line 5)",
    "skipped triage-copy.md: duplicate_name",
    "skipped untitled.md: missing_field"
  ]);
  assert.equal(definitions.length, 1);
  assert.equal(errors.length, 4);
});

test("a missing directory loads nothing and reports nothing", async () => {
  const { definitions, errors } = await load("/nonexistent/omega-agents");
  assert.deepEqual([definitions.length, errors.length], [0, 0]);
});

test("the approvals floor: require_approval or deny, never looser; deny drops unattended", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await floor();
  assert.deepEqual(printed(log), [
    "require_approval: unattended=true",
    "deny: unattended=false",
    "refused: approvals_floor_violation"
  ]);
});
