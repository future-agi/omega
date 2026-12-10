import { createHash } from "node:crypto";
import { mkdtemp, readdir, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import path from "node:path";
import { describe, expect, it } from "vitest";
import { schemaCommand, type SchemaCommandIo } from "./schema-command.js";

describe("schema CLI command", () => {
  it("says what sdk-codegen generates and that its Python output is not an Omega SDK for Python", async () => {
    const help = await runSchemaCommand(["--help"], 0, false);
    expect(help).toContain(
      "sdk-codegen generates model sources from the AgentSpec, Agent Interaction Protocol and Runtime Adapter Bridge schemas for each --language (typescript and python when none is given). Client routes are generated only from an --openapi document. Use --out-dir to write the generated files.\nThe python output is generated source for your own package and, with --openapi, client code for your own API, not an Omega SDK for Python."
    );
  });

  it("prints portable schema artifact definitions", async () => {
    const result = await runSchemaCommand(["artifacts", "--json"]);

    expect(result.artifacts.some((artifact: { readonly kind: string }) => artifact.kind === "agent_spec")).toBe(true);
    expect(result.artifacts.some((artifact: { readonly kind: string }) => artifact.kind === "proof_receipt")).toBe(true);
    expect(result.artifacts.some((artifact: { readonly kind: string }) => artifact.kind === "runtime_adapter")).toBe(true);
    expect(result.artifacts.some((artifact: { readonly kind: string }) => artifact.kind === "regression_pack")).toBe(true);
  });

  it("writes the proof receipt schema artifact", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-proof-receipt-schema-"));
    try {
      const outputPath = path.join(tmp, "proof-receipt.schema.json");
      await runSchemaCommand(["proof-receipt", "--out", outputPath], 0, false);
      const schema = JSON.parse(await readFile(outputPath, "utf8")) as {
        readonly $id?: string;
        readonly $defs?: Record<string, unknown>;
      };

      expect(schema.$id).toContain("proof-receipt.schema.json");
      expect(schema.$defs?.VisualProofReceipt).toBeTruthy();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("writes the runtime adapter schema artifact", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-runtime-adapter-schema-"));
    try {
      const outputPath = path.join(tmp, "runtime-adapter.schema.json");
      await runSchemaCommand(["runtime-adapter", "--out", outputPath], 0, false);
      const schema = JSON.parse(await readFile(outputPath, "utf8")) as {
        readonly $id?: string;
        readonly $defs?: Record<string, unknown>;
      };

      expect(schema.$id).toContain("runtime-adapter.schema.json");
      expect(schema.$defs?.RuntimeAdapterManifest).toBeTruthy();
      expect(schema.$defs?.RuntimeAdapterLifecycleRecord).toBeTruthy();
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("plans evidence-gated migrations and fails --check until gates are approved", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-schema-cli-"));
    try {
      const artifactPath = path.join(tmp, "workflow-eval.json");
      await writeFile(artifactPath, JSON.stringify({ id: "suite", metadata: { omegaSchemaVersion: "2026-01-01" } }), "utf8");

      const blocked = await runSchemaCommand(
        ["migration-plan", "--kind", "workflow_eval_suite", "--artifact", artifactPath, "--check", "--json"],
        1
      );
      expect(blocked.plan.status).toBe("migration_required");
      expect(blocked.readiness.status).toBe("review_required");
      expect(blocked.readiness.missingGateIds).toEqual([
        "suite_parser",
        "workflow_trace_replay",
        "communication_eval",
        "baseline_scorecard"
      ]);

      const ready = await runSchemaCommand([
        "migration-plan",
        "--kind",
        "workflow_eval_suite",
        "--artifact",
        artifactPath,
        "--approved-gates",
        blocked.readiness.missingGateIds.join(","),
        "--approved-by",
        "schema-review",
        "--check",
        "--json"
      ]);
      expect(ready.readiness.status).toBe("ready");
      expect(ready.readiness.message).toContain("schema-review");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("stamps schema metadata without mutating the source artifact", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-schema-stamp-"));
    try {
      const sourcePath = path.join(tmp, "agent.json");
      const outputPath = path.join(tmp, "agent.stamped.json");
      await writeFile(
        sourcePath,
        JSON.stringify({ id: "agent", name: "Agent", instructions: "Do work.", model: "echo" }),
        "utf8"
      );

      await runSchemaCommand(["stamp", "--kind", "agent_spec", "--artifact", sourcePath, "--out", outputPath], 0, false);
      const source = JSON.parse(await readFile(sourcePath, "utf8")) as { readonly metadata?: unknown };
      const stamped = JSON.parse(await readFile(outputPath, "utf8")) as {
        readonly metadata?: { readonly omegaSchemaVersion?: string; readonly omegaSchemaArtifactKind?: string };
      };

      expect(source.metadata).toBeUndefined();
      expect(stamped.metadata?.omegaSchemaVersion).toBe("2026-05-25");
      expect(stamped.metadata?.omegaSchemaArtifactKind).toBe("agent_spec");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("generates SDK binding manifests and language source files", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-schema-bindings-"));
    try {
      const result = await runSchemaCommand([
        "bindings",
        "--language",
        "typescript",
        "--out-dir",
        tmp,
        "--json"
      ]);

      expect(result.plan.languages.map((language: { readonly language: string }) => language.language)).toEqual(["typescript"]);
      expect(result.files.map((file: { readonly path: string }) => path.relative(tmp, file.path))).toEqual([
        "omega-sdk-bindings.json",
        "typescript/src/omega-sdk-bindings.ts"
      ]);
      const typescript = await readFile(path.join(tmp, "typescript", "src", "omega-sdk-bindings.ts"), "utf8");
      expect(typescript).toContain("export const OMEGA_SDK_BINDINGS");
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("rejects Python bindings with the supported languages before writing files", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-schema-no-python-bindings-"));
    const writes: string[] = [];
    const io: SchemaCommandIo = { stdout: { write: (chunk: string | Uint8Array) => { writes.push(String(chunk)); return true; } } };
    try {
      await expect(schemaCommand(["bindings", "--language", "python", "--out-dir", tmp, "--json"], io))
        .rejects.toThrow("Unsupported SDK binding language: python. Supported languages: typescript, go, java, kotlin, rust, dotnet");
      expect(await readdir(tmp)).toEqual([]);
      expect(writes).toEqual([]);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });

  it("generates SDK model and client route source files", async () => {
    const tmp = await mkdtemp(path.join(tmpdir(), "omega-schema-sdk-codegen-"));
    try {
      const openApiPath = path.join(tmp, "openapi.json");
      await writeFile(openApiPath, JSON.stringify(openApiFixture()), "utf8");

      const result = await runSchemaCommand([
        "sdk-codegen",
        "--language",
        "python",
        "--language",
        "typescript",
        "--language",
        "go",
        "--openapi",
        openApiPath,
        "--out-dir",
        tmp,
        "--json"
      ]);

      expect(result.plan.models.some((model: { readonly name: string }) => model.name === "AgentSpec")).toBe(true);
      expect(result.plan.models.some((model: { readonly name: string }) => model.name === "AgentMessage")).toBe(true);
      expect(result.plan.routes.map((route: { readonly operationId: string }) => route.operationId)).toEqual(["listAgents"]);
      expect(result.plan.clientConformanceFixtures.map((fixture: { readonly operationId: string }) => fixture.operationId)).toEqual(["listAgents"]);
      expect(result.files.map((file: { readonly path: string }) => path.relative(tmp, file.path))).toEqual([
        "omega-sdk-codegen.json",
        "omega-sdk-client-conformance.json",
        "python/pyproject.toml",
        "python/omega_generated_sdk/__init__.py",
        "python/omega_generated_sdk/generated_models.py",
        "python/omega_generated_sdk/generated_client.py",
        "python/tests/test_generated_client_conformance.py",
        "python/examples/quickstart.py",
        "typescript/package.json",
        "typescript/tsconfig.json",
        "typescript/src/omega-sdk-models.ts",
        "typescript/src/omega-sdk-client-routes.ts",
        "typescript/src/omega-sdk-client-conformance.ts",
        "typescript/examples/quickstart.mjs",
        "go/go.mod",
        "go/omega/generated_models.go",
        "go/omega/generated_client.go",
        "go/omega/generated_client_conformance_test.go",
        "go/examples/quickstart/main.go"
      ]);
      const pythonPackage = await readFile(path.join(tmp, "python", "pyproject.toml"), "utf8");
      const pythonModels = await readFile(path.join(tmp, "python", "omega_generated_sdk", "generated_models.py"), "utf8");
      const pythonClient = await readFile(path.join(tmp, "python", "omega_generated_sdk", "generated_client.py"), "utf8");
      const pythonConformance = await readFile(path.join(tmp, "python", "tests", "test_generated_client_conformance.py"), "utf8");
      const pythonQuickstart = await readFile(path.join(tmp, "python", "examples", "quickstart.py"), "utf8");
      const typescriptPackage = await readFile(path.join(tmp, "typescript", "package.json"), "utf8");
      const typescriptConfig = await readFile(path.join(tmp, "typescript", "tsconfig.json"), "utf8");
      const typescriptModels = await readFile(path.join(tmp, "typescript", "src", "omega-sdk-models.ts"), "utf8");
      const typescriptClient = await readFile(path.join(tmp, "typescript", "src", "omega-sdk-client-routes.ts"), "utf8");
      const typescriptConformance = await readFile(path.join(tmp, "typescript", "src", "omega-sdk-client-conformance.ts"), "utf8");
      const typescriptQuickstart = await readFile(path.join(tmp, "typescript", "examples", "quickstart.mjs"), "utf8");
      const goMod = await readFile(path.join(tmp, "go", "go.mod"), "utf8");
      const goModels = await readFile(path.join(tmp, "go", "omega", "generated_models.go"), "utf8");
      const goClient = await readFile(path.join(tmp, "go", "omega", "generated_client.go"), "utf8");
      const goConformance = await readFile(path.join(tmp, "go", "omega", "generated_client_conformance_test.go"), "utf8");
      const goQuickstart = await readFile(path.join(tmp, "go", "examples", "quickstart", "main.go"), "utf8");
      const conformance = await readFile(path.join(tmp, "omega-sdk-client-conformance.json"), "utf8");
      expect(pythonPackage).toContain("omega-generated-sdk");
      expect(pythonPackage).toContain("description = \"Code generated by Omega's sdk-codegen (not an Omega SDK for Python).\"");
      expect(pythonModels).toContain("class AgentSpec:");
      expect(pythonClient).toContain("OMEGA_CLIENT_ROUTES");
      expect(pythonClient).toContain("build_list_agents_request");
      expect(pythonClient).toContain("execute_omega_client_request");
      expect(pythonClient).toContain("class OmegaGeneratedClient");
      expect(pythonClient).toContain("def list_agents(");
      expect(pythonConformance).toContain("GeneratedClientConformanceTest");
      expect(pythonConformance).toContain("test_generated_client_operation_methods");
      expect(pythonQuickstart).toContain("build_omega_client_request");
      expect(typescriptPackage).toContain('"name": "omega-generated-sdk"');
      expect(typescriptConfig).toContain("NodeNext");
      expect(typescriptModels).toContain("export interface AgentMessage");
      expect(typescriptClient).toContain("buildListAgentsRequest");
      expect(typescriptClient).toContain("executeOmegaClientRequest");
      expect(typescriptClient).toContain("export class OmegaGeneratedClient");
      expect(typescriptClient).toContain("async listAgents(");
      expect(typescriptConformance).toContain("runOmegaSdkClientConformanceTests");
      expect(typescriptConformance).toContain("OMEGA_CLIENT_OPERATION_METHODS");
      expect(typescriptQuickstart).toContain("buildOmegaClientRequest");
      expect(goMod).toContain("module omega.generated/sdk");
      expect(goModels).toContain("type AgentSpec struct");
      expect(goClient).toContain("func BuildListAgentsRequest");
      expect(goClient).toContain("func ExecuteOmegaClientRequest");
      expect(goClient).toContain("type OmegaGeneratedClient struct");
      expect(goConformance).toContain("TestGeneratedClientOperationMethods");
      expect(goQuickstart).toContain("BuildOmegaClientRequest");
      expect(conformance).toContain("\"fixtures\"");

      const blockedReport = await runSchemaCommand(
        ["sdk-conformance-report", "--generated-dir", tmp, "--check", "--json"],
        1
      );
      expect(blockedReport.report.status).toBe("failed");
      expect(blockedReport.report.issues.map((issue: { readonly code: string }) => issue.code)).toEqual([
        "missing_execution_evidence",
        "missing_quickstart_execution_evidence",
        "missing_execution_evidence",
        "missing_quickstart_execution_evidence",
        "missing_execution_evidence",
        "missing_quickstart_execution_evidence"
      ]);

      // OMEGA-QA-049: these caller-asserted strings used to make the report pass
      // for three languages with nothing executed. They are now recorded as
      // `asserted` and cannot satisfy --check.
      const assertedReport = await runSchemaCommand([
        "sdk-conformance-report",
        "--generated-dir",
        tmp,
        "--result",
        "python:passed:1:python-unittest",
        "--result",
        "typescript:passed:1:typescript-runner",
        "--result",
        "go:passed:1:go-test",
        "--quickstart-result",
        "python:passed:python-quickstart",
        "--quickstart-result",
        "typescript:passed:typescript-quickstart",
        "--quickstart-result",
        "go:passed:go-quickstart",
        "--check",
        "--json"
      ], 1);
      expect(assertedReport.report.status).toBe("failed");
      expect(assertedReport.report.issues.map((issue: { readonly code: string }) => issue.code)).toEqual(
        expect.arrayContaining(["unverified_execution_evidence", "unverified_quickstart_execution_evidence"])
      );
      expect(assertedReport.report.languageReports.every((report: { readonly passed: boolean }) => report.passed)).toBe(false);

      // Runner-produced results documents DO satisfy it: fixture ids that ran,
      // plus the digest of the manifest the runner loaded.
      const manifest = JSON.parse(conformance) as { readonly fixtures: readonly { readonly id: string }[] };
      const fixturesDigest = createHash("sha256").update(conformance).digest("hex");
      const resultsArgs: string[] = [];
      for (const language of ["python", "typescript", "go"]) {
        const resultsPath = path.join(tmp, `${language}.results.json`);
        await writeFile(resultsPath, `${JSON.stringify({
          protocol: "omega-sdk-conformance-results/v0",
          kind: "conformance",
          language,
          status: "passed",
          runner: `${language} conformance runner`,
          fixturesDigest,
          fixtures: manifest.fixtures.map((fixture) => ({ id: fixture.id, status: "passed" }))
        }, null, 2)}\n`, "utf8");
        const quickstartPath = path.join(tmp, `${language}.quickstart.json`);
        await writeFile(quickstartPath, `${JSON.stringify({
          protocol: "omega-sdk-conformance-results/v0",
          kind: "quickstart",
          language,
          status: "passed",
          runner: `${language} quickstart`,
          fixtures: []
        }, null, 2)}\n`, "utf8");
        resultsArgs.push("--results", resultsPath, "--quickstart-results", quickstartPath);
      }

      const passedReport = await runSchemaCommand([
        "sdk-conformance-report",
        "--generated-dir",
        tmp,
        ...resultsArgs,
        "--check",
        "--json"
      ]);
      expect(passedReport.report.status).toBe("passed");
      expect(passedReport.report.languageReports).toEqual(expect.arrayContaining([
        expect.objectContaining({
          language: "go",
          execution: expect.objectContaining({ verification: "executed", fixturesDigest }),
          quickstartExecution: expect.objectContaining({ status: "passed", verification: "executed" })
        })
      ]));
      expect(passedReport.report.requiredFiles).toEqual(expect.arrayContaining([
        "python/pyproject.toml",
        "python/omega_generated_sdk/generated_models.py",
        "python/examples/quickstart.py",
        "typescript/package.json",
        "typescript/src/omega-sdk-client-routes.ts",
        "typescript/examples/quickstart.mjs",
        "go/go.mod",
        "go/omega/generated_client.go",
        "go/examples/quickstart/main.go"
      ]));
      expect(passedReport.report.languageReports.every((report: { readonly passed: boolean }) => report.passed)).toBe(true);
    } finally {
      await rm(tmp, { recursive: true, force: true });
    }
  });
});

async function runSchemaCommand(args: string[], expectedCode = 0, parseJson = true): Promise<any> {
  const chunks: string[] = [];
  const io: SchemaCommandIo = {
    stdout: {
      write(chunk: string): boolean {
        chunks.push(chunk);
        return true;
      }
    }
  };
  const code = await schemaCommand(args, io);
  expect(code).toBe(expectedCode);
  return parseJson ? JSON.parse(chunks.join("")) : chunks.join("");
}

function openApiFixture(): Record<string, unknown> {
  return {
    openapi: "3.1.0",
    info: { title: "Omega Test API", version: "0.0.1" },
    paths: {
      "/agents": {
        get: {
          operationId: "listAgents",
          summary: "List registered agents",
          security: [{ OmegaBearerAuth: [] }],
          responses: { "200": { description: "OK" } }
        }
      }
    }
  };
}

// sdk-conformance-report's evidence options are real
// runtime inputs (schema-command.ts reads --quickstart-results and --result), so its usage line names them as syntax,
// not only in the detail prose; the family help and help --all render the same line (family-command-coverage.test.ts).
describe("sdk-conformance-report's usage line carries its evidence options", () => {
  it("names --quickstart-results <file> and --result <language:status:count:ref> as options", async () => {
    const help = (await runSchemaCommand(["--help"], 0, false)) as string;
    const line = help.split("\n").find((text) => text.trimStart().startsWith("omega schema sdk-conformance-report "));
    expect(line).toBeDefined();
    expect(line).toContain("[--quickstart-results <file>]");
    expect(line).toContain("[--result <language:status:count:ref>]");
    expect(line).toContain("--generated-dir sdks/generated");
    expect(line).toContain("[--check] [--json]");
    expect(help).toContain("Pass each language's quickstart results with --quickstart-results <file>; the report lists languages with no quickstart evidence.");
  });
});
