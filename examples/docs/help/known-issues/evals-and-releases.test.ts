// Known issues, "Evals, releases and observability": each test asserts what the code does today. Its
// name says what a user should expect instead, then what happens today.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { test, type TestContext } from "node:test";
import {
  FileOmegaAuditLogStore,
  OtelEgressSink,
  agent,
  authorizeOmegaOperation,
  capabilitySet,
  createGroundTruthReceipt,
  createOmega,
  createSyscallTable,
  decidePromotion,
  echoModel,
  syscallForToolCall,
  type EvalJudgeSpec,
  type ToolPermissionRequirement
} from "@omega/core";

const REPO = resolve(import.meta.dirname, "../../../..");
const CLI = join(REPO, "packages/cli/dist/index.js");

function scratch(t: TestContext) {
  const dir = mkdtempSync(join(tmpdir(), "omega-known-issues-releases-"));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const env = {
    PATH: process.env.PATH ?? "",
    HOME: dir,
    OMEGA_HOME: join(dir, ".omega-home"),
    GIT_CONFIG_GLOBAL: join(dir, ".gitconfig"),
    OMEGA_NO_UPDATE_CHECK: "1",
    NO_COLOR: "1"
  };
  const omega = (...args: string[]) =>
    spawnSync(process.execPath, [CLI, ...args], { cwd: dir, env, encoding: "utf8", input: "", timeout: 60_000 });
  const spec = (name: string, model: string) => {
    writeFileSync(join(dir, name), JSON.stringify({ id: "support", name: "Support", instructions: "Answer briefly.", model, tools: [] }));
    return name;
  };
  return { dir, omega, spec };
}

type Release = { id: string; status: string; policy: Record<string, unknown>; gates: { id: string; status: string }[] };
const releaseOf = (stdout: string) => (JSON.parse(stdout) as { release: Release }).release;

// Fixed (L18): this used to pin that a flag reset the JSON policy's other flag-backed requirements.
test("a --require-* flag adds to a JSON --policy and keeps the policy's own requirements", (t) => {
  const { omega, spec } = scratch(t);
  const file = spec("support.agent.json", "echo");
  const policy = JSON.stringify({ requireBenchmarkEvidence: true });

  const alone = releaseOf(omega("release", "create", "--spec", file, "--policy", policy, "--json").stdout);
  assert.equal(alone.policy.requireBenchmarkEvidence, true);
  assert.equal(alone.gates.find((gate) => gate.id === "benchmark")?.status, "pending");

  const withFlag = releaseOf(
    omega("release", "create", "--spec", file, "--policy", policy, "--require-sdk-conformance", "--json").stdout
  );
  assert.equal(withFlag.policy.requireSdkConformance, true);
  assert.equal(withFlag.policy.requireBenchmarkEvidence, true, "the policy's own requirement stays");
  assert.equal(withFlag.gates.find((gate) => gate.id === "benchmark")?.status, "pending");
});

// Fixed (L18): this used to pin that a vendor-model spec was blocked (echo-only contract check) and
// that release create exited 0 for a blocked release.
test("release create checks the contract against the spec's model and exits 1 when the release is blocked", (t) => {
  const { omega, spec } = scratch(t);
  const vendor = omega("release", "create", "--spec", spec("vendor.agent.json", "openai:gpt-4o-mini"));
  assert.equal(vendor.status, 0, vendor.stdout);
  assert.doesNotMatch(vendor.stdout, /^Omega release: blocked$/m);
  assert.doesNotMatch(vendor.stdout, /REQUIRED FAILED contract/);

  const blocked = omega("release", "create", "--spec", spec("unknown.agent.json", "nosuchvendor:model"));
  assert.equal(blocked.status, 1, "a blocked release is a failure");
  assert.match(blocked.stdout, /^Omega release: blocked$/m);
  assert.match(blocked.stdout, /- REQUIRED FAILED contract: Contract \S+ is blocked\./);

  const id = /^Release: (\S+)$/m.exec(blocked.stdout)![1]!;
  assert.equal(omega("release", "promote", id).status, 1, "promote refuses it too");
});

test("a promotion uses only receipts about its subject: a passing receipt about another subject is rejected", () => {
  const receipt = createGroundTruthReceipt({
    subject: { kind: "code", id: "fix-login-timeout" },
    verifier: { id: "ci-runner", kind: "execution", trustTier: "strong", independent: true },
    checks: [{ id: "tests", status: "passed", assertions: ["the login suite exits 0"] }]
  });
  const decision = decidePromotion({
    subject: { kind: "code", id: "drop-audit-log" },
    producer: { id: "coding-agent" },
    receipts: [receipt]
  });
  assert.equal(decision.decision, "reject");
  assert.match(decision.reason, /receipt_subject_mismatch/);
});

test("a simulation rejects an unknown judge kind before any model call (fixed: it used to fail after the turn ran)", async () => {
  let calls = 0;
  const echo = echoModel();
  const app = createOmega({
    providers: [{ ...echo, id: "echo", generate: (request) => (calls += 1, echo.generate(request)) }],
    agents: [agent({ name: "Desk", instructions: "Repeat the request.", model: "echo" })]
  });
  const judges = [{ kind: "output.fuzzy" } as unknown as EvalJudgeSpec];
  await assert.rejects(
    app.simulate({ name: "Typo", turns: [{ input: "Hi", judges }] }),
    { message: "$.turns[0].judges[0].kind is not a supported eval judge." }
  );
  assert.equal(calls, 0, "no model call was made");
});

// Fixed (L13): this used to pin that a misspelt --decision listed every entry.
test("audit logs list refuses an unknown --decision with an input error", async (t) => {
  const { dir, omega } = scratch(t);
  const permission = (surface: "document" | "network", grant: "read" | "send"): ToolPermissionRequirement => ({
    id: `${surface}.${grant}`, label: grant, surface, grants: [grant], scope: "app", reason: grant, risk: "low", duration: "per-call"
  });
  const table = createSyscallTable({
    policy: { roles: [] },
    auditLog: new FileOmegaAuditLogStore(join(dir, "audit-log.json")),
    grantsFor: () => capabilitySet([{ surface: "document", grants: ["read"] }])
  });
  const principal = { id: "agent:support", roles: [] };
  for (const [toolName, required] of [["read_ticket", permission("document", "read")], ["post_webhook", permission("network", "send")]] as const) {
    await table.authorize(syscallForToolCall({ principal, toolName, callId: toolName, annotations: { permissions: [required] } }));
  }
  const count = (...args: string[]) =>
    (JSON.parse(omega("audit", "logs", "list", "--store", "audit-log.json", ...args, "--json").stdout) as unknown[]).length;
  assert.equal(count("--decision", "deny"), 1);
  const misspelt = omega("audit", "logs", "list", "--store", "audit-log.json", "--decision", "denied", "--json");
  assert.equal(misspelt.status, 2, "a misspelt value is an input error");
  assert.match(misspelt.stdout, /--decision must be allow or deny \(got denied\)/);
});

test("an audit entry's recordedAt is validated: text that is not an ISO 8601 time is rejected", async (t) => {
  const { dir } = scratch(t);
  const store = new FileOmegaAuditLogStore(join(dir, "audit-log.json"));
  const authorization = authorizeOmegaOperation(
    { id: "agent:support", roles: [] },
    { action: "read", resource: "document", resourceId: "read_ticket" },
    { roles: [] }
  );
  await store.record(authorization, { recordedAt: "2026-09-25T09:00:00.000Z" });
  await assert.rejects(store.record(authorization, { recordedAt: "yesterday" }), TypeError);
  const listed = await store.list();
  assert.deepEqual(listed.map((entry) => entry.recordedAt), ["2026-09-25T09:00:00.000Z"]);
});

test("the OTLP sink bounds each request with a timeout signal", async () => {
  const inits: RequestInit[] = [];
  const sink = new OtelEgressSink({
    endpoint: "http://127.0.0.1:4318",
    flushOnExit: false,
    fetch: async (_url, init) => {
      inits.push(init ?? {});
      return new Response(null, { status: 200 });
    }
  });
  const at = "2026-09-25T09:00:00.000Z";
  await sink.record({ id: "e1", traceId: "t1", runId: "r1", kind: "run.started", timestamp: at, data: {} });
  await sink.record({ id: "e2", traceId: "t1", runId: "r1", kind: "run.finished", timestamp: at, data: {} });
  await sink.flush();
  assert.ok(inits.length >= 1);
  assert.ok(inits.every((init) => init.signal instanceof AbortSignal));
});
