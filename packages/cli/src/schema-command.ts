import { SCHEMA_COMMANDS, renderFamilyHelp } from "./family-command-lines.js";
import { mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import path from "node:path";
import {
  createOmegaSdkConformanceReport,
  createOmegaSdkBindingPlan,
  createOmegaSdkCodegenPlan,
  evaluateOmegaSchemaMigrationReadiness,
  formatOmegaSchemaMigrationPlan,
  formatOmegaSdkBindingPlan,
  formatOmegaSdkCodegenPlan,
  listOmegaSchemaArtifacts,
  listOmegaSdkBindingLanguages,
  omegaAgentInteractionProtocolSchema,
  omegaAgentSpecSchema,
  omegaProofReceiptSchema,
  omegaRuntimeAdapterSchema,
  planOmegaSchemaMigration,
  renderOmegaSdkBindingFiles,
  renderOmegaSdkCodegenFiles,
  stampOmegaSchemaVersion,
  omegaSdkConformanceDigest,
  omegaSdkConformancePassedFixtureIds,
  parseOmegaSdkConformanceResults,
  type JsonObject,
  type OmegaSdkBindingLanguage,
  type OmegaSdkCodegenLanguage,
  type OmegaSdkCodegenPlan,
  type OmegaSdkConformanceExecutionEvidence,
  type OmegaSdkQuickstartExecutionEvidence,
  type OmegaSchemaArtifactDefinition,
  type OmegaSchemaArtifactKind,
  type OmegaSchemaMigrationEvidence
} from "@omega/core";

export interface SchemaCommandIo {
  readonly stdout: Pick<NodeJS.WriteStream, "write">;
}

export async function schemaCommand(args: string[], io: SchemaCommandIo = { stdout: process.stdout }): Promise<number> {
  const command = args[0] ?? "agent-spec";
  const commandArgs = args.slice(1);

  if (command === "help" || command === "--help") {
    printSchemaHelp(io);
    return 0;
  }

  if (command === "agent-spec" || command === "agent-interaction-protocol" || command === "proof-receipt" || command === "runtime-adapter") {
    await writeSchema(command, commandArgs, io);
    return 0;
  }

  if (command === "artifacts" || command === "list") {
    await listSchemaArtifacts(commandArgs, io);
    return 0;
  }

  if (command === "migration-plan" || command === "plan") {
    return schemaMigrationPlan(commandArgs, io);
  }

  if (command === "stamp") {
    await schemaStamp(commandArgs, io);
    return 0;
  }

  if (command === "bindings" || command === "sdk-bindings" || command === "codegen") {
    await schemaSdkBindings(commandArgs, io);
    return 0;
  }

  if (command === "sdk-codegen" || command === "generated-sdk") {
    await schemaSdkCodegen(commandArgs, io);
    return 0;
  }

  if (command === "sdk-conformance-report" || command === "sdk-conformance") {
    return schemaSdkConformanceReport(commandArgs, io);
  }

  throw new Error(`Unknown schema command: ${command}`);
}

async function writeSchema(subject: "agent-spec" | "agent-interaction-protocol" | "proof-receipt" | "runtime-adapter", args: string[], io: SchemaCommandIo): Promise<void> {
  const schemas: Record<typeof subject, JsonObject> = {
    "agent-spec": omegaAgentSpecSchema,
    "agent-interaction-protocol": omegaAgentInteractionProtocolSchema,
    "proof-receipt": omegaProofReceiptSchema,
    "runtime-adapter": omegaRuntimeAdapterSchema
  };
  const outputPath = valueAfter(args, "--out");
  await writeJsonOutput(schemas[subject], outputPath, io, outputPath !== undefined ? `Wrote ${outputPath}\n` : undefined);
}

async function listSchemaArtifacts(args: string[], io: SchemaCommandIo): Promise<void> {
  const artifacts = listOmegaSchemaArtifacts().map(schemaArtifactToJson);
  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify({ artifacts }, null, 2)}\n`);
    return;
  }
  for (const artifact of artifacts) {
    io.stdout.write(`${artifact.kind}: ${artifact.currentVersion} (${artifact.stability}) - ${artifact.label}\n`);
  }
}

async function schemaMigrationPlan(args: string[], io: SchemaCommandIo): Promise<number> {
  const kind = schemaArtifactKindFromArgs(args, "omega schema migration-plan --kind <artifactKind> [--artifact file.json]");
  const artifactPath = valueAfter(args, "--artifact") ?? valueAfter(args, "--file") ?? valueAfter(args, "--input");
  const document = artifactPath === undefined ? undefined : await readJsonFile(artifactPath);
  const sourceVersion = valueAfter(args, "--source-version");
  const targetVersion = valueAfter(args, "--target-version");
  const evidenceRefs = valuesFromArgs(args, ["--evidence-ref", "--evidence"]);
  const plan = planOmegaSchemaMigration({
    artifactKind: kind,
    ...(document !== undefined ? { document } : {}),
    ...(sourceVersion !== undefined ? { sourceVersion } : {}),
    ...(targetVersion !== undefined ? { targetVersion } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {})
  });
  const readiness = evaluateOmegaSchemaMigrationReadiness(plan, schemaMigrationEvidenceFromArgs(args));
  const output = {
    ...(artifactPath !== undefined ? { artifact: artifactPath } : {}),
    plan,
    readiness
  };
  const outputPath = valueAfter(args, "--out");
  if (hasFlag(args, "--json") || outputPath !== undefined) {
    await writeJsonOutput(output, outputPath, io, outputPath !== undefined ? `Wrote ${outputPath}\n` : undefined);
  } else {
    io.stdout.write(`${formatOmegaSchemaMigrationPlan(plan)}\nReadiness: ${readiness.status} - ${readiness.message}\n`);
  }
  return hasFlag(args, "--check") && readiness.status !== "ready" ? 1 : 0;
}

async function schemaStamp(args: string[], io: SchemaCommandIo): Promise<void> {
  const kind = schemaArtifactKindFromArgs(args, "omega schema stamp --kind <artifactKind> --artifact file.json [--out stamped.json]");
  const artifactPath = valueAfter(args, "--artifact") ?? valueAfter(args, "--file") ?? valueAfter(args, "--input");
  if (artifactPath === undefined) {
    throw new Error("omega schema stamp requires --artifact file.json.");
  }
  const document = await readJsonFile(artifactPath);
  if (!isJsonObject(document)) {
    throw new Error(`Schema stamp input must be a JSON object: ${artifactPath}`);
  }
  const version = valueAfter(args, "--version");
  const stamped = stampOmegaSchemaVersion(document, {
    artifactKind: kind,
    ...(version !== undefined ? { version } : {})
  });
  const outputPath = valueAfter(args, "--out");
  await writeJsonOutput(stamped, outputPath, io, outputPath !== undefined ? `Wrote ${outputPath}\n` : undefined);
}

async function schemaSdkBindings(args: string[], io: SchemaCommandIo): Promise<void> {
  const languages = sdkBindingLanguagesFromArgs(args);
  const schemaVersion = valueAfter(args, "--schema-version");
  const plan = createOmegaSdkBindingPlan({
    ...(languages.length > 0 ? { languages } : {}),
    ...(schemaVersion !== undefined ? { schemaVersion } : {})
  });
  const files = renderOmegaSdkBindingFiles(plan);
  const outDir = valueAfter(args, "--out-dir");

  if (outDir !== undefined) {
    for (const file of files) {
      const outputPath = path.join(outDir, file.path);
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, file.content, "utf8");
    }
  }

  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify({
      ...(outDir !== undefined ? { outDir } : {}),
      plan,
      files: files.map((file) => ({
        language: file.language,
        kind: file.kind,
        path: outDir === undefined ? file.path : path.join(outDir, file.path),
        bytes: Buffer.byteLength(file.content, "utf8"),
        ...(outDir === undefined && hasFlag(args, "--include-content") ? { content: file.content } : {})
      }))
    }, null, 2)}\n`);
    return;
  }

  io.stdout.write(`${formatOmegaSdkBindingPlan(plan)}\n`);
  for (const file of files) {
    io.stdout.write(`- ${outDir === undefined ? file.path : path.join(outDir, file.path)} (${file.kind}, ${file.language})\n`);
  }
}

async function schemaSdkCodegen(args: string[], io: SchemaCommandIo): Promise<void> {
  const languages = sdkCodegenLanguagesFromArgs(args);
  const schemaVersion = valueAfter(args, "--schema-version");
  const openApiPath = valueAfter(args, "--openapi") ?? valueAfter(args, "--openapi-file");
  const openApiDocument = openApiPath === undefined ? undefined : await readJsonFile(openApiPath);
  if (openApiDocument !== undefined && !isJsonObject(openApiDocument)) {
    throw new Error(`OpenAPI input must be a JSON object: ${openApiPath}`);
  }
  const plan = createOmegaSdkCodegenPlan({
    ...(languages.length > 0 ? { languages } : {}),
    ...(schemaVersion !== undefined ? { schemaVersion } : {}),
    ...(openApiDocument !== undefined ? { openApiDocument } : {})
  });
  const files = renderOmegaSdkCodegenFiles(plan);
  const outDir = valueAfter(args, "--out-dir");

  if (outDir !== undefined) {
    for (const file of files) {
      const outputPath = path.join(outDir, file.path);
      await mkdir(path.dirname(outputPath), { recursive: true });
      await writeFile(outputPath, file.content, "utf8");
    }
  }

  if (hasFlag(args, "--json")) {
    io.stdout.write(`${JSON.stringify({
      ...(outDir !== undefined ? { outDir } : {}),
      ...(openApiPath !== undefined ? { openApi: openApiPath } : {}),
      plan,
      files: files.map((file) => ({
        language: file.language,
        kind: file.kind,
        path: outDir === undefined ? file.path : path.join(outDir, file.path),
        bytes: Buffer.byteLength(file.content, "utf8"),
        ...(outDir === undefined && hasFlag(args, "--include-content") ? { content: file.content } : {})
      }))
    }, null, 2)}\n`);
    return;
  }

  io.stdout.write(`${formatOmegaSdkCodegenPlan(plan)}\n`);
  for (const file of files) {
    io.stdout.write(`- ${outDir === undefined ? file.path : path.join(outDir, file.path)} (${file.kind}, ${file.language})\n`);
  }
}

async function schemaSdkConformanceReport(args: string[], io: SchemaCommandIo): Promise<number> {
  const generatedDir = valueAfter(args, "--generated-dir") ?? valueAfter(args, "--dir") ?? valueAfter(args, "--out-dir");
  if (generatedDir === undefined) {
    throw new Error("omega schema sdk-conformance-report requires --generated-dir sdks/generated.");
  }
  const planPath = path.join(generatedDir, "omega-sdk-codegen.json");
  const fixturePath = path.join(generatedDir, "omega-sdk-client-conformance.json");
  const plan = sdkCodegenPlanFromJson(await readJsonFile(planPath), planPath);
  // The manifest BYTES are the shared fact between this report and each runner:
  // whatever a runner hashed must be what is being reported on. (OMEGA-QA-049)
  const fixtureContent = await readFile(fixturePath, "utf8");
  const fixtureIds = sdkConformanceFixtureIdsFromJson(parseJsonOfFile(fixtureContent, fixturePath), fixturePath);
  const report = createOmegaSdkConformanceReport({
    plan,
    availableFilePaths: await listRelativeFiles(generatedDir),
    fixtureIds,
    fixturesDigest: omegaSdkConformanceDigest(fixtureContent),
    executions: [
      ...(await sdkConformanceExecutionsFromResultFiles(args)),
      ...sdkConformanceExecutionsFromArgs(args)
    ],
    quickstartExecutions: [
      ...(await sdkQuickstartExecutionsFromResultFiles(args)),
      ...sdkQuickstartExecutionsFromArgs(args)
    ]
  });
  const output = { generatedDir, report };
  const outputPath = valueAfter(args, "--out");
  if (hasFlag(args, "--json") || outputPath !== undefined) {
    await writeJsonOutput(output, outputPath, io, outputPath !== undefined ? `Wrote ${outputPath}\n` : undefined);
  } else {
    io.stdout.write(`Omega SDK conformance report: ${report.status}\n`);
    io.stdout.write(`Fixtures: ${report.fixtureCount}\n`);
    for (const language of report.languageReports) {
      io.stdout.write(`- ${language.language}: ${language.passed ? "passed" : "failed"} (${language.runnerPath})\n`);
    }
    for (const issue of report.issues) {
      io.stdout.write(`! ${issue.code}: ${issue.message}\n`);
    }
  }
  return hasFlag(args, "--check") && report.status !== "passed" ? 1 : 0;
}

function schemaMigrationEvidenceFromArgs(args: string[]): OmegaSchemaMigrationEvidence {
  const approvedGateIds = valuesFromArgs(args, ["--approved-gate", "--gate", "--approved-gates"]);
  const evidenceRefs = valuesFromArgs(args, ["--approval-evidence", "--review-evidence"]);
  const approvedBy = valueAfter(args, "--approved-by");
  return {
    ...(approvedGateIds.length > 0 ? { approvedGateIds } : {}),
    ...(evidenceRefs.length > 0 ? { evidenceRefs } : {}),
    ...(approvedBy !== undefined ? { approvedBy } : {})
  };
}

/**
 * Read runner-produced `omega-sdk-conformance-results/v0` documents. This is the
 * only evidence that can make a conformance report pass: it names the fixture ids
 * that actually ran and the digest of the manifest the runner loaded.
 */
async function sdkConformanceExecutionsFromResultFiles(
  args: string[]
): Promise<OmegaSdkConformanceExecutionEvidence[]> {
  const evidence: OmegaSdkConformanceExecutionEvidence[] = [];
  for (const resultsPath of valuesFromArgs(args, ["--results", "--conformance-results"])) {
    const content = await readFile(resultsPath, "utf8");
    const results = parseOmegaSdkConformanceResults(parseJsonOfFile(content, resultsPath), resultsPath);
    if (results.kind !== "conformance") {
      throw new Error(`SDK conformance results file is a ${results.kind} document: ${resultsPath}`);
    }
    if (!isOmegaSdkCodegenLanguage(results.language)) {
      throw new Error(`Unsupported SDK conformance results language: ${results.language} (${resultsPath})`);
    }
    const passedFixtureIds = omegaSdkConformancePassedFixtureIds(results);
    evidence.push({
      language: results.language,
      status: results.status,
      fixtureCount: passedFixtureIds.length,
      evidenceRef: `${resultsPath}#sha256:${omegaSdkConformanceDigest(content)}`,
      verification: "executed",
      fixtureIds: passedFixtureIds,
      resultsPath,
      ...(results.fixturesDigest !== undefined ? { fixturesDigest: results.fixturesDigest } : {})
    });
  }
  return evidence;
}

async function sdkQuickstartExecutionsFromResultFiles(
  args: string[]
): Promise<OmegaSdkQuickstartExecutionEvidence[]> {
  const evidence: OmegaSdkQuickstartExecutionEvidence[] = [];
  for (const resultsPath of valuesFromArgs(args, ["--quickstart-results"])) {
    const content = await readFile(resultsPath, "utf8");
    const results = parseOmegaSdkConformanceResults(parseJsonOfFile(content, resultsPath), resultsPath);
    if (results.kind !== "quickstart") {
      throw new Error(`SDK quickstart results file is a ${results.kind} document: ${resultsPath}`);
    }
    if (!isOmegaSdkCodegenLanguage(results.language)) {
      throw new Error(`Unsupported SDK quickstart results language: ${results.language} (${resultsPath})`);
    }
    evidence.push({
      language: results.language,
      status: results.status,
      evidenceRef: `${resultsPath}#sha256:${omegaSdkConformanceDigest(content)}`,
      verification: "executed",
      resultsPath
    });
  }
  return evidence;
}

function sdkConformanceExecutionsFromArgs(args: string[]): OmegaSdkConformanceExecutionEvidence[] {
  return valuesFromArgs(args, ["--result", "--execution"]).map((raw) => {
    const [languageRaw, statusRaw, fixtureCountRaw, ...evidenceParts] = raw.split(":");
    if (languageRaw === undefined || !isOmegaSdkCodegenLanguage(languageRaw)) {
      throw new Error(`Unsupported SDK conformance result language: ${languageRaw ?? raw}`);
    }
    if (statusRaw !== "passed" && statusRaw !== "failed") {
      throw new Error(`SDK conformance result status must be passed or failed: ${raw}`);
    }
    const fixtureCount = Number(fixtureCountRaw);
    if (!Number.isInteger(fixtureCount) || fixtureCount < 0) {
      throw new Error(`SDK conformance result fixture count must be a non-negative integer: ${raw}`);
    }
    const evidenceRef = evidenceParts.join(":");
    if (!evidenceRef) {
      throw new Error(`SDK conformance result requires an evidence ref: ${raw}`);
    }
    return {
      language: languageRaw,
      status: statusRaw,
      fixtureCount,
      evidenceRef,
      // A string a caller typed. Recorded, marked, and unable to pass a gate.
      verification: "asserted"
    };
  });
}

function sdkQuickstartExecutionsFromArgs(args: string[]): OmegaSdkQuickstartExecutionEvidence[] {
  return valuesFromArgs(args, ["--quickstart-result", "--quickstart-execution"]).map((raw) => {
    const [languageRaw, statusRaw, ...evidenceParts] = raw.split(":");
    if (languageRaw === undefined || !isOmegaSdkCodegenLanguage(languageRaw)) {
      throw new Error(`Unsupported SDK quickstart result language: ${languageRaw ?? raw}`);
    }
    if (statusRaw !== "passed" && statusRaw !== "failed") {
      throw new Error(`SDK quickstart result status must be passed or failed: ${raw}`);
    }
    const evidenceRef = evidenceParts.join(":");
    if (!evidenceRef) {
      throw new Error(`SDK quickstart result requires an evidence ref: ${raw}`);
    }
    return {
      language: languageRaw,
      status: statusRaw,
      evidenceRef,
      verification: "asserted"
    };
  });
}

function schemaArtifactKindFromArgs(args: string[], usage: string): OmegaSchemaArtifactKind {
  const raw = valueAfter(args, "--kind") ?? valueAfter(args, "--artifact-kind") ?? firstPositionalArg(args, [
    "--kind",
    "--artifact-kind",
    "--artifact",
    "--file",
    "--input",
    "--source-version",
    "--target-version",
    "--evidence-ref",
    "--evidence",
    "--approved-gate",
    "--gate",
    "--approved-gates",
    "--approval-evidence",
    "--review-evidence",
    "--approved-by",
    "--out",
    "--version"
  ]);
  if (raw === undefined) {
    throw new Error(usage);
  }
  const normalized = raw.replace(/-/g, "_");
  if (isOmegaSchemaArtifactKind(normalized)) {
    return normalized;
  }
  throw new Error(`Unsupported schema artifact kind: ${raw}`);
}

function sdkBindingLanguagesFromArgs(args: string[]): OmegaSdkBindingLanguage[] {
  return valuesFromArgs(args, ["--language", "--lang"])
    .map((language) => language.replace(/-/g, "_"))
    .map((language) => {
      if (isOmegaSdkBindingLanguage(language)) {
        return language;
      }
      throw new Error(`Unsupported SDK binding language: ${language}. Supported languages: ${listOmegaSdkBindingLanguages().map(({ language: supported }) => supported).join(", ")}`);
    });
}

function sdkCodegenLanguagesFromArgs(args: string[]): OmegaSdkCodegenLanguage[] {
  return valuesFromArgs(args, ["--language", "--lang"])
    .map((language) => language.replace(/-/g, "_"))
    .map((language) => {
      if (isOmegaSdkCodegenLanguage(language)) {
        return language;
      }
      throw new Error(`Unsupported SDK codegen language: ${language}`);
    });
}

function isOmegaSdkCodegenLanguage(value: string): value is OmegaSdkCodegenLanguage {
  return value === "typescript" || value === "python" || value === "go";
}

function isOmegaSdkBindingLanguage(value: string): value is OmegaSdkBindingLanguage {
  return listOmegaSdkBindingLanguages().some(({ language }) => language === value);
}

function isOmegaSchemaArtifactKind(value: string): value is OmegaSchemaArtifactKind {
  return listOmegaSchemaArtifacts().some((artifact) => artifact.kind === value);
}

function schemaArtifactToJson(artifact: OmegaSchemaArtifactDefinition): JsonObject {
  return {
    kind: artifact.kind,
    label: artifact.label,
    currentVersion: artifact.currentVersion,
    stability: artifact.stability,
    metadataPath: artifact.metadataPath,
    parserRefs: [...artifact.parserRefs],
    requiredMigrationGates: [...artifact.requiredMigrationGates],
    rollbackEvidence: [...artifact.rollbackEvidence],
    description: artifact.description
  };
}

function valuesFromArgs(args: string[], flags: readonly string[]): string[] {
  return flags.flatMap((flag) => valuesAfter(args, flag)).flatMap((value) => value.split(",")).map((value) => value.trim()).filter(Boolean);
}

function valuesAfter(args: string[], flag: string): string[] {
  const values: string[] = [];
  for (let index = 0; index < args.length; index += 1) {
    if (args[index] === flag && args[index + 1] !== undefined) {
      values.push(args[index + 1]!);
      index += 1;
    }
  }
  return values;
}

function valueAfter(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  return index >= 0 ? args[index + 1] : undefined;
}

function firstPositionalArg(args: string[], valueFlags: readonly string[]): string | undefined {
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index]!;
    if (arg.startsWith("--")) {
      if (valueFlags.includes(arg)) {
        index += 1;
      }
      continue;
    }
    return arg;
  }
  return undefined;
}

function hasFlag(args: string[], flag: string): boolean {
  return args.includes(flag);
}

async function readJsonFile(filePath: string): Promise<unknown> {
  return readJsonInput(filePath, "omega schema");
}

async function listRelativeFiles(rootDir: string): Promise<string[]> {
  const files: string[] = [];
  async function visit(currentDir: string): Promise<void> {
    const entries = await readdir(currentDir, { withFileTypes: true });
    for (const entry of entries) {
      const fullPath = path.join(currentDir, entry.name);
      if (entry.isDirectory()) {
        await visit(fullPath);
      } else if (entry.isFile()) {
        files.push(path.relative(rootDir, fullPath).split(path.sep).join("/"));
      }
    }
  }
  await visit(rootDir);
  return files.sort((left, right) => left.localeCompare(right));
}

function sdkCodegenPlanFromJson(value: unknown, filePath: string): OmegaSdkCodegenPlan {
  if (!isJsonObject(value)) {
    throw new Error(`SDK codegen manifest must be a JSON object: ${filePath}`);
  }
  const languages = value.languages;
  if (!Array.isArray(languages) || !languages.every((language) => typeof language === "string" && isOmegaSdkCodegenLanguage(language))) {
    throw new Error(`SDK codegen manifest has unsupported languages: ${filePath}`);
  }
  if (typeof value.id !== "string" || typeof value.schemaVersion !== "string" || !Array.isArray(value.clientConformanceFixtures)) {
    throw new Error(`SDK codegen manifest is missing required conformance fields: ${filePath}`);
  }
  return value as unknown as OmegaSdkCodegenPlan;
}

function sdkConformanceFixtureIdsFromJson(value: unknown, filePath: string): string[] {
  if (!isJsonObject(value) || !Array.isArray(value.fixtures)) {
    throw new Error(`SDK client conformance file must contain a fixtures array: ${filePath}`);
  }
  return value.fixtures.map((fixture, index) => {
    if (!isJsonObject(fixture) || typeof fixture.id !== "string") {
      throw new Error(`SDK client conformance fixture ${index} is missing an id: ${filePath}`);
    }
    return fixture.id;
  });
}

async function writeJsonOutput(value: unknown, outputPath: string | undefined, io: SchemaCommandIo, message?: string): Promise<void> {
  const content = `${JSON.stringify(value, null, 2)}\n`;
  if (outputPath === undefined) {
    io.stdout.write(content);
    return;
  }
  await mkdir(path.dirname(outputPath), { recursive: true });
  await writeFile(outputPath, content, "utf8");
  if (message !== undefined) {
    io.stdout.write(message);
  }
}

function isJsonObject(value: unknown): value is JsonObject {
  return Boolean(value) && typeof value === "object" && !Array.isArray(value);
}

function printSchemaHelp(io: SchemaCommandIo): void {
  io.stdout.write(`omega schema

Commands:
${renderFamilyHelp(SCHEMA_COMMANDS)}

Conformance evidence: --results takes a runner-produced omega-sdk-conformance-results/v0 document (fixture ids + the sha256 of the fixture manifest the runner loaded). The older --result / --quickstart-result strings are caller-ASSERTED: they are recorded and marked as such, and can no longer make a report pass under --check.

Schema migration plans are evidence contracts for SDKs, Builder exports, release records, and CI. Newer-than-runtime artifacts fail closed; older or unversioned artifacts require parser, replay, gate, and rollback evidence before promotion.

sdk-codegen generates model sources from the AgentSpec, Agent Interaction Protocol and Runtime Adapter Bridge schemas for each --language (typescript and python when none is given). Client routes are generated only from an --openapi document. Use --out-dir to write the generated files.
The python output is generated source for your own package and, with --openapi, client code for your own API, not an Omega SDK for Python.
`);
}

// Imported last (hoisted) so the lines above keep their numbers.
import { readJsonInput } from "./run-spec-file.js";

// Imported last (imports are hoisted) so the line numbers above are unchanged.
import { parseJsonOfFile } from "./json-file.js";
