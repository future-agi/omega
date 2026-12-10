// The on-call team: two agents in one app share one store; the fixer's restart waits for an
// approval; a tool writes the incident to the store; a new process recalls it; another tenant does
// not. The same code runs on SQLite, on the pgvector driver and on another vendor's wire format.
import assert from "node:assert/strict";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { PgVectorMemoryStore, SqliteVectorMemoryStore } from "@omega/core";
import { MODELS } from "../../_shared/models.ts";
import { withReplay } from "@omega/core/testing";
import { pgStandIn } from "../../integrations/memory/m06/pgvector-stand-in.ts";
import { main as output } from "./oncall-team-output.ts";
import { main, restartService } from "./oncall-team.ts";
import {
  EMPTY_RECALL_SYSTEM,
  INCIDENT,
  ON_CALL_LINES,
  onCallExchanges,
  REFUSAL,
  RUNBOOK
} from "./replies.ts";

// Keyless: never let a caller's live-model choice reach these runs.
delete process.env.OMEGA_LIVE_MODEL;

function inTempDir<T>(run: (dir: string) => Promise<T>): Promise<T> {
  const dir = mkdtempSync(join(tmpdir(), "omega-docs-oncall-"));
  return run(dir).finally(() => rmSync(dir, { recursive: true, force: true }));
}

const printed = (log: { mock: { calls: { arguments: unknown[] }[] } }) =>
  log.mock.calls.map((call) => call.arguments[0]);

test("on SQLite: one store for the team, a gated restart, memory that outlives the process", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const ran: string[] = [];
  const original = restartService.execute;
  t.mock.method(restartService, "execute", (input: { service: string; environment: string }, context: never) => {
    ran.push(input.environment);
    return original(input, context);
  });

  const { result, requests } = await inTempDir((dir) =>
    withReplay({ exchanges: onCallExchanges() }, () =>
      main(() => SqliteVectorMemoryStore.open(join(dir, "oncall-memory.db")))
    )
  );
  assert.deepEqual(printed(log), ON_CALL_LINES);

  // Least privilege: triage (tools: []) is offered only the handoff; the fixer only its two tools; both can ask each other.
  assert.deepEqual(requests.map((r) => r.view.tools.join(",")), [
    "ask_agent,ask_agent_result,omega_handoff",
    "restart_service,record_incident,ask_agent,ask_agent_result",
    "restart_service,record_incident,ask_agent,ask_agent_result",
    "restart_service,record_incident,ask_agent,ask_agent_result",
    "ask_agent,ask_agent_result,omega_handoff",
    "restart_service,record_incident,ask_agent,ask_agent_result",
    "restart_service,record_incident,ask_agent,ask_agent_result",
    "ask_agent,ask_agent_result,omega_handoff"
  ]);
  // Monday: both agents recall the tenant's runbook from the shared store.
  for (const index of [0, 1]) assert.ok(requests[index]!.view.system.includes(RUNBOOK));
  assert.ok(!requests[1]!.view.system.includes(INCIDENT));
  // Tuesday, after the store was closed and reopened: yesterday's incident is recalled first.
  for (const index of [4, 5]) {
    const system = requests[index]!.view.system;
    assert.ok(system.includes(INCIDENT) && system.includes(RUNBOOK));
    assert.ok(system.indexOf(INCIDENT) < system.indexOf(RUNBOOK), "the incident ranks above the runbook");
  }
  // The approval gate: staging ran, prod never ran, and the model read the refusal and its reason.
  assert.deepEqual(ran, ["staging"]);
  assert.equal(requests[6]!.view.toolResults.at(-1)!.output, REFUSAL);
  const [, tuesday, globex] = result.runs;
  assert.deepEqual(tuesday!.toolResults[0]!.metadata?.approval, {
    required: true,
    approved: false,
    reviewerId: "change-policy"
  });
  // Another tenant: nothing recalled, so the system prompt is the instructions and the empty-recall answer policy.
  assert.equal(requests[7]!.view.system, EMPTY_RECALL_SYSTEM);
  assert.equal(globex!.memoriesRecalled, undefined);
  // The tool wrote one workspace record, for the run's workspace, never the model's choice.
  assert.equal(result.incidents.length, 1);
  assert.equal(result.incidents[0]!.content, INCIDENT);
  assert.equal(result.incidents[0]!.scope, "workspace");
  assert.equal(result.incidents[0]!.workspaceId, "acme");
});

test("the same team code on the pgvector driver prints the same run", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const database = pgStandIn(); // (one database, reopened by the second process)
  await withReplay({ exchanges: onCallExchanges() }, () =>
    main(() => PgVectorMemoryStore.open({ client: database }))
  );
  assert.deepEqual(printed(log), ON_CALL_LINES);
  const inserts = database.statements.filter((statement) => statement.sql.includes("(id, scope, record)"));
  assert.equal(inserts.length, 2, "the runbook and the incident went to PostgreSQL");
});

test("OMEGA_LIVE_MODEL picks the provider: the same code on Anthropic's wire format", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  process.env.OMEGA_LIVE_MODEL = MODELS.anthropic;
  try {
    const { requests } = await inTempDir((dir) =>
      withReplay({ exchanges: onCallExchanges(MODELS.anthropic) }, () =>
        main(() => SqliteVectorMemoryStore.open(join(dir, "oncall-memory.db")))
      )
    );
    assert.ok(requests.every((request) => request.view.wire === "anthropic-messages"));
    assert.ok(requests.every((request) => request.view.model === "claude-sonnet-4-6"));
  } finally {
    delete process.env.OMEGA_LIVE_MODEL;
  }
  assert.deepEqual(printed(log), ON_CALL_LINES);
});

test("the output script prints the run the page shows", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  await output();
  assert.deepEqual(printed(log), ON_CALL_LINES);
});
