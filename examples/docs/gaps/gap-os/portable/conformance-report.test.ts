// SDK conformance evidence, keyless: the generated TypeScript runner and quickstart really run, and
// the built CLI judges their results. The generated package's own build is clean, and a results file
// from another generation is refused.
import assert from "node:assert/strict";
import { createHash } from "node:crypto";
import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { test } from "node:test";
import {
  createOmegaSdkCodegenPlan,
  createOmegaSdkConformanceReport,
  renderOmegaSdkCodegenFiles
} from "@omega/core";
import { OPENAPI } from "./codegen.ts";
import { main } from "./conformance-report.ts";
import { node, omega, tsc } from "./run-tools.ts";

test("only runner-produced results plus a quickstart result make the report pass", async (t) => {
  const log = t.mock.method(console, "log", () => {});
  const r = await main();
  assert.deepEqual(log.mock.calls.map((call) => call.arguments[0]), [
    "build: clean, dist/ written",
    "runner: passed (sdk_client_request_001_health, sdk_client_request_002_getTicket)",
    "quickstart: GET /health",
    "--results: exit 1",
    "  Omega SDK conformance report: failed",
    "  Fixtures: 2",
    "  - typescript: failed (typescript/src/omega-sdk-client-conformance.ts)",
    "  ! missing_quickstart_execution_evidence: Missing generated SDK quickstart execution evidence for typescript.",
    "--results --quickstart-results: exit 0",
    "  Omega SDK conformance report: passed",
    "  Fixtures: 2",
    "  - typescript: passed (typescript/src/omega-sdk-client-conformance.ts)",
    "--result --quickstart-results: exit 1",
    "  Omega SDK conformance report: failed",
    "  Fixtures: 2",
    "  - typescript: failed (typescript/src/omega-sdk-client-conformance.ts)",
    "  ! unverified_execution_evidence: SDK conformance evidence for typescript is caller-asserted (ci-log); supply a runner-produced omega-sdk-conformance-results/v0 document."
  ]);

  // The generated package's own build step type-checks its client code cleanly.
  assert.equal(r.build.status, 0, r.build.stdout);
  assert.equal(r.build.stdout, "");

  // The runner wrote the results document from the fixtures it executed, with the manifest's digest.
  assert.equal(r.runner.status, 0);
  assert.equal(r.results.protocol, "omega-sdk-conformance-results/v0");
  assert.equal(r.results.kind, "conformance");
  assert.equal(r.results.language, "typescript");
  const manifest = renderOmegaSdkCodegenFiles(r.plan).find((file) => file.path === "omega-sdk-client-conformance.json");
  assert.equal(r.results.fixturesDigest, createHash("sha256").update(manifest!.content).digest("hex"));

  assert.equal(r.quickstart.status, 0);
  assert.deepEqual([r.runnerOnly.status, r.both.status, r.typed.status], [1, 0, 1]);
});

test("the generated package script builds before it runs the fixtures", () => {
  const plan = createOmegaSdkCodegenPlan({ languages: ["typescript"], openApiDocument: OPENAPI });
  const pkg = renderOmegaSdkCodegenFiles(plan).find((file) => file.path === "typescript/package.json");
  const scripts = JSON.parse(pkg!.content).scripts;
  assert.equal(scripts.build, "tsc -p tsconfig.json");
  assert.match(scripts["test:conformance"], /^npm run build && /);
  assert.deepEqual(Object.keys(JSON.parse(pkg!.content).devDependencies).sort(), ["@types/node", "typescript"]);
});

test("results from another generation are refused, and --out writes the report", async () => {
  const work = await mkdtemp(join(tmpdir(), "omega-sdk-stale-"));
  const sdk = join(work, "sdks", "generated");
  const write = async (generatedAt: string) => {
    const plan = createOmegaSdkCodegenPlan({ languages: ["typescript"], openApiDocument: OPENAPI, generatedAt });
    for (const file of renderOmegaSdkCodegenFiles(plan)) {
      await mkdir(dirname(join(sdk, file.path)), { recursive: true });
      await writeFile(join(sdk, file.path), file.content);
    }
  };
  try {
    await write("2026-09-27T00:00:00.000Z");
    tsc(join(sdk, "typescript"));
    const emit = "import('./dist/omega-sdk-client-conformance.js').then((m) => m.emitOmegaSdkConformanceResults())";
    node(join(sdk, "typescript"), ["-e", emit], {
      OMEGA_SDK_CONFORMANCE_MANIFEST: join(sdk, "omega-sdk-client-conformance.json"),
      OMEGA_SDK_CONFORMANCE_RESULTS: join(work, "typescript.results.json")
    });
    await writeFile(join(work, "typescript.quickstart.json"), JSON.stringify({
      protocol: "omega-sdk-conformance-results/v0", kind: "quickstart", language: "typescript", status: "passed", runner: "node examples/quickstart.mjs"
    }));
    const evidence = ["--results", "typescript.results.json", "--quickstart-results", "typescript.quickstart.json"];
    const fresh = omega(work, "schema", "sdk-conformance-report", "--generated-dir", "sdks/generated", ...evidence, "--check", "--out", "sdk.report.json");
    assert.equal(fresh.status, 0);
    assert.equal(fresh.stdout, "Wrote sdk.report.json\n");
    const written = JSON.parse(await readFile(join(work, "sdk.report.json"), "utf8"));
    assert.equal(written.report.status, "passed");
    assert.equal(written.report.languageReports[0].execution.verification, "executed");

    await write("2026-09-28T00:00:00.000Z"); // same fixture ids, different manifest bytes
    const stale = omega(work, "schema", "sdk-conformance-report", "--generated-dir", "sdks/generated", ...evidence, "--check");
    assert.equal(stale.status, 1);
    assert.match(stale.stdout, /^! fixture_manifest_digest_mismatch: SDK conformance run for typescript loaded a different fixture manifest/m);
    assert.match(stale.stdout, /^Omega SDK conformance report: failed$/m, "the mismatch fails the report");
    assert.match(stale.stdout, /^- typescript: passed /m, "while the language line still reads passed");

    const malformed = omega(work, "schema", "sdk-conformance-report", "--generated-dir", "sdks/generated", "--results", "typescript.quickstart.json");
    assert.notEqual(malformed.status, 0);
    assert.match(malformed.stderr, /SDK conformance results file is a quickstart document/);
  } finally {
    await rm(work, { recursive: true, force: true });
  }
});

test("createOmegaSdkConformanceReport trusts the verification it is given; absent means asserted", () => {
  const plan = createOmegaSdkCodegenPlan({ languages: ["typescript"], openApiDocument: OPENAPI });
  const files = renderOmegaSdkCodegenFiles(plan).map((file) => file.path);
  const fixtureIds = plan.clientConformanceFixtures.map((fixture) => fixture.id);
  const report = (verification?: "executed", availableFilePaths = files) => createOmegaSdkConformanceReport({
    plan,
    availableFilePaths,
    executions: [{ language: "typescript", status: "passed", evidenceRef: "ci", fixtureCount: fixtureIds.length, fixtureIds, ...(verification ? { verification } : {}) }],
    quickstartExecutions: [{ language: "typescript", status: "passed", evidenceRef: "ci", ...(verification ? { verification } : {}) }]
  });
  assert.equal(report("executed").status, "passed");
  assert.deepEqual(report().issues.map((issue) => issue.code), ["unverified_execution_evidence", "unverified_quickstart_execution_evidence"]);
  const missing = report("executed", files.filter((path) => !path.endsWith("quickstart.mjs")));
  assert.deepEqual(missing.issues.map((issue) => issue.code), ["missing_required_file"]);
  assert.equal(createOmegaSdkConformanceReport({ plan, availableFilePaths: files }).issues.filter((issue) => issue.code.startsWith("missing_")).length, 2, "no evidence: the runner and the quickstart are both missing");
});
