// The `omega schema` commands the page shows, run from the repository root with the built CLI.
import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";

const run = (...args: string[]) =>
  spawnSync(process.execPath, ["packages/cli/dist/index.js", "schema", ...args], { encoding: "utf8" });
const LEGACY = "examples/docs/gaps/gap-os/portable/legacy-agent.json";

test("migration-plan reports what an unversioned spec needs, and --check fails until it has it", () => {
  const plan = run("migration-plan", "--kind", "agent_spec", "--artifact", LEGACY);
  assert.equal(plan.status, 0);
  assert.match(plan.stdout, /^AgentSpec: review_required \(unversioned -> 2026-05-25\)$/m);
  const checked = run("migration-plan", "--kind", "agent_spec", "--artifact", LEGACY, "--check");
  assert.equal(checked.status, 1);
  const gates = "schema_parser,framework_conformance,regression_replay,release_binding";
  const approved = run("migration-plan", "--kind", "agent_spec", "--artifact", LEGACY, "--approved-gates", gates, "--check");
  assert.equal(approved.status, 0);
  assert.match(approved.stdout, /Readiness: ready - Schema migration gates are satisfied\./);
});

test("stamp prints the spec with its schema version and kind", () => {
  const stamped = run("stamp", "--kind", "agent_spec", "--artifact", LEGACY);
  assert.equal(stamped.status, 0);
  assert.deepEqual(JSON.parse(stamped.stdout).metadata, {
    omegaSchemaVersion: "2026-05-25",
    omegaSchemaArtifactKind: "agent_spec"
  });
});

test("a spec written for a newer schema is blocked", () => {
  const blocked = run("migration-plan", "--kind", "agent_spec", "--source-version", "2027-01-01", "--check");
  assert.equal(blocked.status, 1);
  assert.match(blocked.stdout, /^AgentSpec: blocked \(2027-01-01 -> 2026-05-25\)$/m);
});

test("artifacts lists every versioned kind with its stability", () => {
  const listed = run("artifacts");
  assert.equal(listed.status, 0);
  assert.match(listed.stdout, /^agent_spec: 2026-05-25 \(stable\) - AgentSpec$/m);
  assert.match(listed.stdout, /^portable_trace_replay: 2026-05-25 \(experimental\) - OmegaPortableTraceReplay$/m);
});

test("bindings plans schema bindings, without routes, and lists the files without writing", () => {
  const planned = run("bindings", "--language", "typescript");
  assert.equal(planned.status, 0);
  assert.match(planned.stdout, /^Languages: typescript$/m);
  assert.match(planned.stdout, /^- typescript\/src\/omega-sdk-bindings\.ts \(source, typescript\)$/m);
  assert.doesNotMatch(planned.stdout, /Client routes/);
  const all = run("bindings");
  assert.equal(all.status, 0);
  assert.match(all.stdout, /^Languages: typescript, go, java, kotlin, rust, dotnet$/m);
  assert.match(all.stdout, /^Artifacts: \d+$/m);
  assert.match(all.stdout, /^Migration gates: schema_parser, /m);
});

test("the schema writers print a JSON Schema", () => {
  const schema = run("agent-spec");
  assert.equal(schema.status, 0);
  assert.equal(typeof JSON.parse(schema.stdout).$schema, "string");
});

test("tickets.openapi.json is the document codegen.ts uses, and sdk-codegen plans from it without writing", async () => {
  const { readFileSync } = await import("node:fs");
  const { OPENAPI } = await import("./codegen.ts");
  const file = "examples/docs/gaps/gap-os/portable/tickets.openapi.json";
  assert.deepEqual(JSON.parse(readFileSync(file, "utf8")), OPENAPI);
  const planned = run("sdk-codegen", "--openapi", file, "--language", "typescript", "--language", "python", "--language", "go");
  assert.equal(planned.status, 0);
  assert.match(planned.stdout, /^Client routes: 2$/m);
  assert.match(planned.stdout, /^- go\/omega\/generated_client\.go \(client, go\)$/m);
});
