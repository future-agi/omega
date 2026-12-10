import { describe, expect, it } from "vitest";
import {
  createOmegaSdkClientConformanceFixtures,
  createOmegaSdkCodegenPlan,
  createOmegaSdkConformanceReport,
  createOmegaSdkModelDescriptors,
  createOmegaSdkRouteDescriptorsFromOpenApi,
  formatOmegaSdkCodegenPlan,
  renderOmegaSdkCodegenFiles,
  type JsonObject
} from "./index.js";

describe("SDK source codegen", () => {
  it("derives SDK model descriptors from AgentSpec and interaction protocol schemas", () => {
    const models = createOmegaSdkModelDescriptors();

    const agentSpec = models.find((model) => model.name === "AgentSpec");
    const memory = models.find((model) => model.name === "MemoryPolicy");
    const agentMessage = models.find((model) => model.name === "AgentMessage");

    expect(agentSpec?.requiredFields).toEqual(["id", "name", "instructions", "model"]);
    expect(agentSpec?.fields.some((field) => field.name === "memory" && field.typescriptType === "MemoryPolicy")).toBe(true);
    expect(memory?.fields.some((field) => field.name === "sharedBlockIds" && field.pythonName === "shared_block_ids")).toBe(true);
    expect(memory?.fields.some((field) => field.name === "sharedBlockIds" && field.goName === "SharedBlockIds")).toBe(true);
    expect(agentMessage?.requiredFields).toContain("from");
    expect(agentMessage?.fields.some((field) => field.name === "from" && field.pythonName === "from_")).toBe(true);
    expect(agentMessage?.fields.some((field) => field.name === "from" && field.goName === "From")).toBe(true);
  });

  it("extracts client route descriptors from OpenAPI", () => {
    const routes = createOmegaSdkRouteDescriptorsFromOpenApi(openApiFixture());

    expect(routes.map((route) => route.operationId)).toEqual(["listAgents", "getAgentById", "submitRun"]);
    expect(routes[0]).toMatchObject({
      method: "GET",
      path: "/agents",
      authRequired: true
    });
    expect(routes[1]?.parameters).toEqual([
      {
        name: "agentId",
        location: "path",
        required: true,
        pythonType: "str",
        typescriptType: "string",
        goType: "string",
        enumValues: []
      }
    ]);
    expect(routes[2]?.requestBody).toMatchObject({
      required: true,
      contentType: "application/json"
    });

    const fixtures = createOmegaSdkClientConformanceFixtures(routes);
    expect(fixtures[1]?.expected.path).toBe("/agents/agentId%20fixture");
    expect(fixtures[2]?.expected.headers["content-type"]).toBe("application/json");
    expect(fixtures[2]?.expected.body).toEqual({
      fixture: "submitRun",
      generatedBy: "omega-sdk-codegen"
    });
  });

  it("renders manifest, model sources, and client route sources", () => {
    const plan = createOmegaSdkCodegenPlan({
      languages: ["python", "typescript", "go"],
      generatedAt: "2026-05-25T00:00:00.000Z",
      openApiDocument: openApiFixture()
    });
    const files = renderOmegaSdkCodegenFiles(plan);

    expect(formatOmegaSdkCodegenPlan(plan)).toContain("Client routes: 3");
    expect(formatOmegaSdkCodegenPlan(plan)).toContain("Client fixtures: 3");
    expect(plan.requiredConformanceFixtures).toContain("generated-client.request-builder-sync");
    expect(plan.requiredConformanceFixtures).toContain("generated-client.transport-execution-sync");
    expect(plan.requiredConformanceFixtures).toContain("generated-sdk.conformance-runner");
    expect(plan.releaseEvidence).toContain("generated_request_builders");
    expect(plan.releaseEvidence).toContain("generated_transport_executor");
    expect(plan.releaseEvidence).toContain("generated_typed_client_methods");
    expect(plan.releaseEvidence).toContain("generated_client_conformance_fixtures");
    expect(plan.releaseEvidence).toContain("generated_conformance_runners");
    expect(plan.releaseEvidence).toContain("generated_quickstart_examples");
    expect(files.map((file) => file.path)).toEqual([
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
    const byPath = new Map(files.map((file) => [file.path, file.content]));
    expect(byPath.get("omega-sdk-codegen.json")).toContain("\"generated-client.route-surface-sync\"");
    expect(byPath.get("omega-sdk-client-conformance.json")).toContain("\"fixtures\"");
    expect(byPath.get("python/pyproject.toml")).toContain("omega-generated-sdk");
    expect(byPath.get("python/pyproject.toml")).toContain("description = \"Code generated by Omega's sdk-codegen (not an Omega SDK for Python).\"");
    expect(byPath.get("python/omega_generated_sdk/generated_models.py")).toContain("class AgentSpec:");
    expect(byPath.get("python/omega_generated_sdk/generated_models.py")).toContain("class AgentMessage:");
    expect(byPath.get("python/omega_generated_sdk/generated_client.py")).toContain("OMEGA_CLIENT_ROUTES");
    expect(byPath.get("python/omega_generated_sdk/generated_client.py")).toContain("build_get_agent_by_id_request");
    expect(byPath.get("python/omega_generated_sdk/generated_client.py")).toContain("build_omega_client_request");
    expect(byPath.get("python/omega_generated_sdk/generated_client.py")).toContain("execute_omega_client_request");
    expect(byPath.get("python/omega_generated_sdk/generated_client.py")).toContain("class OmegaGeneratedClient");
    expect(byPath.get("python/omega_generated_sdk/generated_client.py")).toContain("def get_agent_by_id(");
    expect(byPath.get("python/tests/test_generated_client_conformance.py")).toContain("GeneratedClientConformanceTest");
    expect(byPath.get("python/tests/test_generated_client_conformance.py")).toContain("test_generated_client_operation_methods");
    expect(byPath.get("python/examples/quickstart.py")).toContain("build_omega_client_request");
    expect(byPath.get("typescript/package.json")).toContain('"name": "omega-generated-sdk"');
    // The generated project is named for itself in both languages. On PyPI `omega-agents` (import
    // package `omega_agents`) and on npm the `@omega` scope belong to third parties: an import of the
    // generated package must never resolve to theirs, and no generated name may point a reader at them.
    expect(byPath.get("python/pyproject.toml")).toContain('include = ["omega_generated_sdk*"]');
    for (const [filePath, content] of byPath) {
      expect(filePath, filePath).not.toMatch(/@omega\/|omega[-_]agents/);
      expect(content.match(/@omega\/|omega[-_]agents/), filePath).toBeNull();
    }
    expect(byPath.get("typescript/tsconfig.json")).toContain("NodeNext");
    expect(byPath.get("typescript/src/omega-sdk-models.ts")).toContain("export interface AgentSpec");
    expect(byPath.get("typescript/src/omega-sdk-models.ts")).toContain("export interface AgentSociety");
    expect(byPath.get("typescript/src/omega-sdk-client-routes.ts")).toContain("resolveOmegaClientRoute");
    expect(byPath.get("typescript/src/omega-sdk-client-routes.ts")).toContain("buildOmegaClientRequest");
    expect(byPath.get("typescript/src/omega-sdk-client-routes.ts")).toContain("buildGetAgentByIdRequest");
    expect(byPath.get("typescript/src/omega-sdk-client-routes.ts")).toContain("executeOmegaClientRequest");
    expect(byPath.get("typescript/src/omega-sdk-client-routes.ts")).toContain("export class OmegaGeneratedClient");
    expect(byPath.get("typescript/src/omega-sdk-client-routes.ts")).toContain("async getAgentById(");
    expect(byPath.get("typescript/src/omega-sdk-client-conformance.ts")).toContain("runOmegaSdkClientConformanceTests");
    expect(byPath.get("typescript/src/omega-sdk-client-conformance.ts")).toContain("OMEGA_CLIENT_OPERATION_METHODS");
    expect(byPath.get("typescript/examples/quickstart.mjs")).toContain("buildOmegaClientRequest");
    expect(byPath.get("go/go.mod")).toContain("module omega.generated/sdk");
    expect(byPath.get("go/omega/generated_models.go")).toContain("type AgentSpec struct");
    expect(byPath.get("go/omega/generated_models.go")).toContain("type AgentSociety struct");
    expect(byPath.get("go/omega/generated_client.go")).toContain("func BuildGetAgentByIdRequest");
    expect(byPath.get("go/omega/generated_client.go")).toContain("func ExecuteOmegaClientRequest");
    expect(byPath.get("go/omega/generated_client.go")).toContain("type OmegaGeneratedClient struct");
    expect(byPath.get("go/omega/generated_client.go")).toContain("func (client OmegaGeneratedClient) GetAgentById(");
    expect(byPath.get("go/omega/generated_client_conformance_test.go")).toContain("TestGeneratedClientOperationMethods");
    expect(byPath.get("go/omega/generated_client_conformance_test.go")).toContain("executeOmegaGeneratedOperation");
    expect(byPath.get("go/examples/quickstart/main.go")).toContain("BuildOmegaClientRequest");
  });

  it("creates release-grade SDK conformance reports from generated files and execution evidence", () => {
    const plan = createOmegaSdkCodegenPlan({
      languages: ["python", "typescript", "go"],
      generatedAt: "2026-05-25T00:00:00.000Z",
      openApiDocument: openApiFixture()
    });
    const files = renderOmegaSdkCodegenFiles(plan);
    const fixtureIds = plan.clientConformanceFixtures.map((fixture) => fixture.id);

    const passed = createOmegaSdkConformanceReport({
      plan,
      availableFilePaths: files.map((file) => file.path),
      fixtureIds,
      generatedAt: "2026-05-25T01:00:00.000Z",
      // EXECUTED evidence: a runner-produced results document naming the fixture
      // ids it ran. Caller-asserted strings can no longer make a report pass.
      executions: [
        { language: "python", status: "passed", fixtureCount: fixtureIds.length, evidenceRef: "python.results.json#sha256:aa", verification: "executed", fixtureIds },
        { language: "typescript", status: "passed", fixtureCount: fixtureIds.length, evidenceRef: "typescript.results.json#sha256:bb", verification: "executed", fixtureIds },
        { language: "go", status: "passed", fixtureCount: fixtureIds.length, evidenceRef: "go.results.json#sha256:cc", verification: "executed", fixtureIds }
      ],
      quickstartExecutions: [
        { language: "python", status: "passed", evidenceRef: "python.quickstart.json#sha256:dd", verification: "executed" },
        { language: "typescript", status: "passed", evidenceRef: "typescript.quickstart.json#sha256:ee", verification: "executed" },
        { language: "go", status: "passed", evidenceRef: "go.quickstart.json#sha256:ff", verification: "executed" }
      ]
    });

    expect(passed.status).toBe("passed");
    expect(passed.releaseEvidence).toContain("sdk_conformance_report");
    expect(passed.requiredFiles).toEqual(expect.arrayContaining([
      "python/pyproject.toml",
      "python/omega_generated_sdk/__init__.py",
      "python/omega_generated_sdk/generated_models.py",
      "python/omega_generated_sdk/generated_client.py",
      "python/examples/quickstart.py",
      "typescript/package.json",
      "typescript/tsconfig.json",
      "typescript/src/omega-sdk-models.ts",
      "typescript/src/omega-sdk-client-routes.ts",
      "typescript/examples/quickstart.mjs",
      "go/go.mod",
      "go/omega/generated_models.go",
      "go/omega/generated_client.go",
      "go/examples/quickstart/main.go"
    ]));
    expect(passed.languageReports.every((language) => language.passed)).toBe(true);
    expect(passed.languageReports).toEqual(expect.arrayContaining([
      expect.objectContaining({
        language: "go",
        packageFilesPresent: true,
        quickstartFilesPresent: true,
        quickstartExecution: expect.objectContaining({ status: "passed", verification: "executed" }),
        modelPresent: true,
        clientPresent: true,
        runnerPresent: true
      })
    ]));

    const failed = createOmegaSdkConformanceReport({
      plan,
      availableFilePaths: files
        .filter((file) => !file.path.endsWith("omega-sdk-client-conformance.ts"))
        .filter((file) => !file.path.endsWith("go/omega/generated_client.go"))
        .map((file) => file.path),
      fixtureIds: fixtureIds.slice(1),
      executions: [
        { language: "python", status: "passed", fixtureCount: 1, evidenceRef: "python-unittest" }
      ]
    });

    expect(failed.status).toBe("failed");
    expect(failed.issues.map((issue) => issue.code)).toEqual([
      "missing_required_file",
      "missing_required_file",
      "fixture_manifest_mismatch",
      "incomplete_execution_evidence",
      "unverified_execution_evidence",
      "missing_quickstart_execution_evidence",
      "missing_execution_evidence",
      "missing_quickstart_execution_evidence",
      "missing_execution_evidence",
      "missing_quickstart_execution_evidence"
    ]);
    expect(failed.languageReports).toEqual(expect.arrayContaining([
      expect.objectContaining({ language: "go", clientPresent: false, passed: false })
    ]));
  });

  // OMEGA-QA-049: `--result python:passed:3:python-unittest` made a report read
  // status=passed for three languages with fixtureCount 0 and nothing executed.
  it("refuses to pass a conformance report built from caller-asserted strings", () => {
    const plan = createOmegaSdkCodegenPlan({
      languages: ["python"],
      generatedAt: "2026-05-25T00:00:00.000Z",
      openApiDocument: openApiFixture()
    });
    const files = renderOmegaSdkCodegenFiles(plan);
    const fixtureIds = plan.clientConformanceFixtures.map((fixture) => fixture.id);
    const base = {
      plan,
      availableFilePaths: files.map((file) => file.path),
      fixtureIds,
      generatedAt: "2026-05-25T01:00:00.000Z"
    };

    const asserted = createOmegaSdkConformanceReport({
      ...base,
      executions: [
        { language: "python", status: "passed", fixtureCount: 3, evidenceRef: "python-unittest", verification: "asserted" }
      ],
      quickstartExecutions: [
        { language: "python", status: "passed", evidenceRef: "python-quickstart", verification: "asserted" }
      ]
    });
    expect(asserted.status).toBe("failed");
    expect(asserted.issues.map((issue) => issue.code)).toEqual(expect.arrayContaining([
      "unverified_execution_evidence",
      "unverified_quickstart_execution_evidence"
    ]));
    expect(asserted.languageReports[0]!.passed).toBe(false);

    // Absent verification is treated as asserted, so evidence written before the
    // protocol existed cannot pass by omission.
    const legacy = createOmegaSdkConformanceReport({
      ...base,
      executions: [{ language: "python", status: "passed", fixtureCount: 3, evidenceRef: "python-unittest" }],
      quickstartExecutions: [{ language: "python", status: "passed", evidenceRef: "python-quickstart" }]
    });
    expect(legacy.status).toBe("failed");

    // Executed evidence that does not cover the manifest fixtures is named, not waved through.
    const partial = createOmegaSdkConformanceReport({
      ...base,
      executions: [{
        language: "python",
        status: "passed",
        fixtureCount: fixtureIds.length,
        evidenceRef: "python.results.json#sha256:aa",
        verification: "executed",
        fixtureIds: fixtureIds.slice(1)
      }],
      quickstartExecutions: [{ language: "python", status: "passed", evidenceRef: "q.json", verification: "executed" }]
    });
    expect(partial.status).toBe("failed");
    expect(partial.issues.map((issue) => issue.code)).toContain("fixture_evidence_mismatch");

    // A runner that read a DIFFERENT fixture manifest than the one being reported on.
    const staleManifest = createOmegaSdkConformanceReport({
      ...base,
      fixturesDigest: "digest-on-disk",
      executions: [{
        language: "python",
        status: "passed",
        fixtureCount: fixtureIds.length,
        evidenceRef: "python.results.json#sha256:aa",
        verification: "executed",
        fixtureIds,
        fixturesDigest: "digest-the-runner-read"
      }],
      quickstartExecutions: [{ language: "python", status: "passed", evidenceRef: "q.json", verification: "executed" }]
    });
    expect(staleManifest.issues.map((issue) => issue.code)).toContain("fixture_manifest_digest_mismatch");
  });

  it("refuses to certify conformance over an empty fixture manifest", () => {
    // The plan behind the reported defect had zero fixtures, which made every
    // "covered N of 0" check pass vacuously.
    const plan = createOmegaSdkCodegenPlan({ languages: ["python"], generatedAt: "2026-05-25T00:00:00.000Z" });
    expect(plan.clientConformanceFixtures).toHaveLength(0);
    const files = renderOmegaSdkCodegenFiles(plan);
    const report = createOmegaSdkConformanceReport({
      plan,
      availableFilePaths: files.map((file) => file.path),
      fixtureIds: [],
      executions: [{
        language: "python",
        status: "passed",
        fixtureCount: 3,
        evidenceRef: "python.results.json",
        verification: "executed",
        fixtureIds: []
      }],
      quickstartExecutions: [{ language: "python", status: "passed", evidenceRef: "q.json", verification: "executed" }]
    });
    expect(report.status).toBe("failed");
    expect(report.issues.map((issue) => issue.code)).toContain("empty_fixture_manifest");
    expect(report.languageReports[0]!.passed).toBe(false);
  });

  it("generates runners that emit their own conformance results document", () => {
    const plan = createOmegaSdkCodegenPlan({
      languages: ["python", "typescript", "go"],
      openApiDocument: openApiFixture()
    });
    const byPath = new Map(renderOmegaSdkCodegenFiles(plan).map((file) => [file.path, file.content]));

    const python = byPath.get("python/tests/test_generated_client_conformance.py")!;
    expect(python).toContain("omega-sdk-conformance-results/v0");
    expect(python).toContain("OMEGA_SDK_CONFORMANCE_RESULTS");
    expect(python).toContain("OMEGA_SDK_CONFORMANCE_MANIFEST");
    expect(python).toContain("hashlib.sha256");

    const typescript = byPath.get("typescript/src/omega-sdk-client-conformance.ts")!;
    expect(typescript).toContain("export async function emitOmegaSdkConformanceResults");
    expect(typescript).toContain("omega-sdk-conformance-results/v0");
    expect(byPath.get("typescript/package.json")!).toContain("emitOmegaSdkConformanceResults");

    const go = byPath.get("go/omega/generated_client_conformance_test.go")!;
    expect(go).toContain("func TestMain(m *testing.M)");
    expect(go).toContain("omega-sdk-conformance-results/v0");
    expect(go).toContain("crypto/sha256");
  });

  // Cross-language fingerprint/conformance equivalence: the canonical conformance fixtures (the
  // expected prepared-requests every binding must reproduce) are a SINGLE source embedded into every
  // language's generated runner — so equivalence is by construction. This proves there is no
  // per-language drift in the contract (every language exercises the identical fixture set) and that
  // the canonical fixtures are deterministic. (It does not claim 7 live runtimes were executed; it
  // proves the contract they would all check against is one consistent, drift-free artifact.)
  it("the conformance contract is identical + drift-free across the generated TS/Python/Go bindings", () => {
    const plan = createOmegaSdkCodegenPlan({
      languages: ["typescript", "python", "go"],
      openApiDocument: openApiFixture()
    });
    const files = renderOmegaSdkCodegenFiles(plan);

    // The canonical conformance fixture set (language "all").
    const canonical = files.find((f) => f.path === "omega-sdk-client-conformance.json");
    expect(canonical).toBeDefined();
    const payload = JSON.parse(canonical!.content) as { fixtures: Array<{ id: string; expected: unknown }> };
    expect(payload.fixtures.length).toBeGreaterThan(0);
    // Every fixture carries an expected prepared-request (the thing each language reproduces).
    for (const fixture of payload.fixtures) {
      expect(typeof fixture.id).toBe("string");
      expect(fixture.expected).toBeDefined();
    }
    const fixtureIds = payload.fixtures.map((f) => f.id);

    // Each language's generated conformance runner exercises EVERY canonical fixture id — no language
    // drops, renames, or drifts a case (which would break equivalence).
    const runnerPaths: Record<string, string> = {
      python: "python/tests/test_generated_client_conformance.py",
      typescript: "typescript/src/omega-sdk-client-conformance.ts",
      go: "go/omega/generated_client_conformance_test.go"
    };
    for (const [language, runnerPath] of Object.entries(runnerPaths)) {
      const runner = files.find((f) => f.path === runnerPath);
      expect(runner, `${language} runner present`).toBeDefined();
      for (const id of fixtureIds) {
        expect(runner!.content.includes(id), `${language} runner exercises fixture ${id}`).toBe(true);
      }
    }

    // Determinism: re-rendering yields an identical canonical fixture set (stable expectations across
    // runs — a prerequisite for any cross-language equivalence claim). Compare the fixtures, not the
    // whole file (which carries a generatedAt timestamp).
    const again = renderOmegaSdkCodegenFiles(
      createOmegaSdkCodegenPlan({
        languages: ["typescript", "python", "go"],
        openApiDocument: openApiFixture()
      })
    );
    const canonicalAgain = again.find((f) => f.path === "omega-sdk-client-conformance.json");
    const payloadAgain = JSON.parse(canonicalAgain!.content) as { fixtures: unknown };
    expect(payloadAgain.fixtures).toEqual(payload.fixtures);
  });
});

function openApiFixture(): JsonObject {
  return {
    openapi: "3.1.0",
    info: { title: "Omega Test API", version: "0.0.1" },
    paths: {
      "/agents": {
        get: {
          operationId: "listAgents",
          summary: "List registered agents",
          security: [{ OmegaBearerAuth: [] }],
          tags: ["agents"],
          responses: { "200": { description: "OK" } }
        }
      },
      "/agents/{agentId}": {
        get: {
          operationId: "getAgentById",
          summary: "Get agent by id",
          security: [{ OmegaBearerAuth: [] }],
          parameters: [
            { name: "agentId", in: "path", required: true, schema: { type: "string" } }
          ],
          responses: { "200": { description: "OK" } }
        }
      },
      "/runs": {
        post: {
          operationId: "submitRun",
          summary: "Submit a durable run",
          security: [{ OmegaApiKey: [] }],
          requestBody: {
            required: true,
            content: {
              "application/json": {
                schema: {
                  type: "object",
                  additionalProperties: { $ref: "#/components/schemas/JsonValue" }
                }
              }
            }
          },
          responses: { "202": { description: "Queued" } }
        }
      }
    },
    components: {
      schemas: {
        JsonValue: {
          oneOf: [
            { type: "null" },
            { type: "string" },
            { type: "number" },
            { type: "boolean" },
            { type: "array", items: { $ref: "#/components/schemas/JsonValue" } },
            { type: "object", additionalProperties: { $ref: "#/components/schemas/JsonValue" } }
          ]
        }
      }
    }
  };
}
