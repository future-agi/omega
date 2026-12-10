import {
  OMEGA_SCHEMA_VERSION,
  listOmegaSchemaArtifacts,
  type OmegaSchemaArtifactDefinition,
  type OmegaSchemaArtifactKind
} from "./schema-versioning.js";
import type { JsonObject } from "./types.js";
import { OMEGA_PUBLISHED_CORE_PACKAGE } from "./published-names.js";

export type OmegaSdkBindingLanguage =
  | "typescript"
  | "go"
  | "java"
  | "kotlin"
  | "rust"
  | "dotnet";

export type OmegaSdkBindingFileKind = "manifest" | "source";

export interface OmegaSdkBindingLanguageDefinition {
  readonly language: OmegaSdkBindingLanguage;
  readonly label: string;
  readonly defaultPath: string;
  readonly packageHint: string;
  readonly runtimeHint: string;
}

export interface OmegaSdkBindingArtifact {
  readonly kind: OmegaSchemaArtifactKind;
  readonly label: string;
  readonly currentVersion: string;
  readonly stability: OmegaSchemaArtifactDefinition["stability"];
  readonly typeName: string;
  readonly metadataPath: string;
  readonly parserRefs: readonly string[];
  readonly requiredMigrationGates: readonly string[];
  readonly rollbackEvidence: readonly string[];
  readonly description: string;
}

export interface OmegaSdkBindingLanguagePlan {
  readonly language: OmegaSdkBindingLanguage;
  readonly label: string;
  readonly packageHint: string;
  readonly runtimeHint: string;
  readonly generatedFilePath: string;
  readonly bindingMode: "generated_source" | "generated_manifest";
  readonly requiredConformance: readonly string[];
}

export interface OmegaSdkBindingPlan {
  readonly id: string;
  readonly schemaVersion: string;
  readonly generatedAt: string;
  readonly languages: readonly OmegaSdkBindingLanguagePlan[];
  readonly artifacts: readonly OmegaSdkBindingArtifact[];
  readonly requiredConformanceFixtures: readonly string[];
  readonly migrationGateIds: readonly string[];
  readonly releaseEvidence: readonly string[];
}

export interface OmegaSdkBindingPlanOptions {
  readonly languages?: readonly OmegaSdkBindingLanguage[];
  readonly schemaVersion?: string;
  readonly generatedAt?: string;
  readonly packagePrefix?: string;
}

export interface OmegaSdkGeneratedBindingFile {
  readonly language: OmegaSdkBindingLanguage | "all";
  readonly kind: OmegaSdkBindingFileKind;
  readonly path: string;
  readonly content: string;
}

export const OMEGA_SDK_BINDING_LANGUAGES: readonly OmegaSdkBindingLanguageDefinition[] = [
  {
    language: "typescript",
    label: "TypeScript",
    defaultPath: "typescript/src/omega-sdk-bindings.ts",
    packageHint: OMEGA_PUBLISHED_CORE_PACKAGE,
    runtimeHint: "Native runtime and builder spine."
  },
  {
    language: "go",
    label: "Go",
    defaultPath: "go/omega/bindings.go",
    packageHint: "omega",
    runtimeHint: "Generated manifest for a future compiled SDK."
  },
  {
    language: "java",
    label: "Java",
    defaultPath: "java/src/main/java/dev/futureagi/omega/OmegaSdkBindings.java",
    packageHint: "dev.futureagi.omega",
    runtimeHint: "Generated manifest for JVM bindings."
  },
  {
    language: "kotlin",
    label: "Kotlin",
    defaultPath: "kotlin/src/main/kotlin/dev/futureagi/omega/OmegaSdkBindings.kt",
    packageHint: "dev.futureagi.omega",
    runtimeHint: "Generated manifest for JVM bindings."
  },
  {
    language: "rust",
    label: "Rust",
    defaultPath: "rust/src/omega_sdk_bindings.rs",
    packageHint: "omega_sdk",
    runtimeHint: "Generated manifest for native and server worker bindings."
  },
  {
    language: "dotnet",
    label: ".NET",
    defaultPath: "dotnet/OmegaSdkBindings.cs",
    packageHint: "FutureAgi.Omega",
    runtimeHint: "Generated manifest for managed bindings."
  }
];

const ARTIFACT_TYPE_NAMES: Record<OmegaSchemaArtifactKind, string> = {
  agent_spec: "AgentSpec",
  agent_interaction_protocol: "AgentInteractionProtocolDocument",
  framework_bundle: "FrameworkBundle",
  workflow: "AgentWorkflow",
  eval_suite: "EvalSuite",
  workflow_eval_suite: "WorkflowEvalSuite",
  simulation_scenario: "SimulationScenario",
  app_proof_bundle: "AppProofBundle",
  proof_receipt: "ProofReceipt",
  runtime_adapter: "RuntimeAdapterBridge",
  wire_contract: "OmegaWireContract",
  transport_binding: "OmegaTransportBinding",
  encoding_codec: "OmegaEncodingCodec",
  portable_trace_replay: "OmegaPortableTraceReplay",
  code_worker_patch_release_gate: "OmegaCodeWorkerPatchReleaseGate",
  regression_pack: "RegressionPack",
  release_record: "AgentReleaseRecord"
};

export function listOmegaSdkBindingLanguages(): readonly OmegaSdkBindingLanguageDefinition[] {
  return OMEGA_SDK_BINDING_LANGUAGES;
}

export function createOmegaSdkBindingPlan(options: OmegaSdkBindingPlanOptions = {}): OmegaSdkBindingPlan {
  const schemaVersion = options.schemaVersion ?? OMEGA_SCHEMA_VERSION;
  const generatedAt = options.generatedAt ?? new Date().toISOString();
  const languages = normalizeLanguages(options.languages);
  const artifacts = listOmegaSchemaArtifacts().map(sdkArtifactFromSchemaArtifact);
  const migrationGateIds = unique(artifacts.flatMap((artifact) => artifact.requiredMigrationGates));
  const languagePlans = languages.map((language) => languagePlan(language));
  return {
    id: `omega_sdk_binding_plan_${schemaVersion.replace(/[^0-9A-Za-z]+/g, "_")}`,
    schemaVersion,
    generatedAt,
    languages: languagePlans,
    artifacts,
    requiredConformanceFixtures: [
      "schema.sync",
      "artifact.migration-plan",
      "agent-spec.roundtrip",
      "interaction-protocol.roundtrip",
      "framework-bundle.check",
      "server-client.serialization"
    ],
    migrationGateIds,
    releaseEvidence: [
      "schema_version",
      "generated_binding_manifest",
      "conformance_fixture_results",
      "migration_readiness",
      "rollback_reference"
    ]
  };
}

export function renderOmegaSdkBindingFiles(plan: OmegaSdkBindingPlan): readonly OmegaSdkGeneratedBindingFile[] {
  const manifest = `${JSON.stringify(bindingPlanToJson(plan), null, 2)}\n`;
  return [
    {
      language: "all",
      kind: "manifest",
      path: "omega-sdk-bindings.json",
      content: manifest
    },
    ...plan.languages.map((language) => ({
      language: language.language,
      kind: "source" as const,
      path: language.generatedFilePath,
      content: renderLanguageSource(plan, language)
    }))
  ];
}

export function formatOmegaSdkBindingPlan(plan: OmegaSdkBindingPlan): string {
  return [
    `Omega SDK binding plan: ${plan.schemaVersion}`,
    `Languages: ${plan.languages.map((language) => language.language).join(", ")}`,
    `Artifacts: ${plan.artifacts.length}`,
    `Migration gates: ${plan.migrationGateIds.join(", ")}`,
    `Conformance: ${plan.requiredConformanceFixtures.join(", ")}`
  ].join("\n");
}

function normalizeLanguages(languages: readonly OmegaSdkBindingLanguage[] | undefined): readonly OmegaSdkBindingLanguage[] {
  const requested = languages === undefined || languages.length === 0
    ? OMEGA_SDK_BINDING_LANGUAGES.map((item) => item.language)
    : languages;
  const known = new Set(OMEGA_SDK_BINDING_LANGUAGES.map((item) => item.language));
  for (const language of requested) {
    if (!known.has(language)) {
      throw new Error(`Unsupported SDK binding language: ${language}`);
    }
  }
  return unique(requested);
}

function languagePlan(language: OmegaSdkBindingLanguage): OmegaSdkBindingLanguagePlan {
  const definition = OMEGA_SDK_BINDING_LANGUAGES.find((item) => item.language === language);
  if (definition === undefined) {
    throw new Error(`Unsupported SDK binding language: ${language}`);
  }
  return {
    language,
    label: definition.label,
    packageHint: definition.packageHint,
    runtimeHint: definition.runtimeHint,
    generatedFilePath: definition.defaultPath,
    bindingMode: language === "typescript" ? "generated_source" : "generated_manifest",
    requiredConformance: [
      `${language}.schema-roundtrip`,
      `${language}.migration-plan-readiness`,
      `${language}.server-serialization`
    ]
  };
}

function sdkArtifactFromSchemaArtifact(artifact: OmegaSchemaArtifactDefinition): OmegaSdkBindingArtifact {
  return {
    kind: artifact.kind,
    label: artifact.label,
    currentVersion: artifact.currentVersion,
    stability: artifact.stability,
    typeName: ARTIFACT_TYPE_NAMES[artifact.kind],
    metadataPath: artifact.metadataPath,
    parserRefs: [...artifact.parserRefs],
    requiredMigrationGates: [...artifact.requiredMigrationGates],
    rollbackEvidence: [...artifact.rollbackEvidence],
    description: artifact.description
  };
}

function bindingPlanToJson(plan: OmegaSdkBindingPlan): JsonObject {
  return {
    id: plan.id,
    schemaVersion: plan.schemaVersion,
    generatedAt: plan.generatedAt,
    languages: plan.languages.map(languagePlanToJson),
    artifacts: plan.artifacts.map(bindingArtifactToJson),
    requiredConformanceFixtures: [...plan.requiredConformanceFixtures],
    migrationGateIds: [...plan.migrationGateIds],
    releaseEvidence: [...plan.releaseEvidence]
  };
}

function languagePlanToJson(plan: OmegaSdkBindingLanguagePlan): JsonObject {
  return {
    language: plan.language,
    label: plan.label,
    packageHint: plan.packageHint,
    runtimeHint: plan.runtimeHint,
    generatedFilePath: plan.generatedFilePath,
    bindingMode: plan.bindingMode,
    requiredConformance: [...plan.requiredConformance]
  };
}

function bindingArtifactToJson(artifact: OmegaSdkBindingArtifact): JsonObject {
  return {
    kind: artifact.kind,
    label: artifact.label,
    currentVersion: artifact.currentVersion,
    stability: artifact.stability,
    typeName: artifact.typeName,
    metadataPath: artifact.metadataPath,
    parserRefs: [...artifact.parserRefs],
    requiredMigrationGates: [...artifact.requiredMigrationGates],
    rollbackEvidence: [...artifact.rollbackEvidence],
    description: artifact.description
  };
}

function renderLanguageSource(plan: OmegaSdkBindingPlan, language: OmegaSdkBindingLanguagePlan): string {
  const payload = JSON.stringify(bindingPlanToJson({
    ...plan,
    languages: [language]
  }), null, 2);
  switch (language.language) {
    case "typescript":
      return [
        "/* Generated by Omega SDK binding codegen. Do not edit by hand. */",
        `export const OMEGA_SDK_BINDINGS = ${payload} as const;`,
        "export type OmegaSdkBindingArtifactKind = typeof OMEGA_SDK_BINDINGS.artifacts[number][\"kind\"];",
        ""
      ].join("\n");
    case "go":
      return [
        "// Generated by Omega SDK binding codegen. Do not edit by hand.",
        "package omega",
        "",
        `const OmegaSdkBindingsJSON = \`${payload}\``,
        ""
      ].join("\n");
    case "java":
      return [
        "// Generated by Omega SDK binding codegen. Do not edit by hand.",
        "package dev.futureagi.omega;",
        "",
        "public final class OmegaSdkBindings {",
        "  private OmegaSdkBindings() {}",
        "  public static final String JSON = \"\"\"",
        payload,
        "  \"\"\";",
        "}",
        ""
      ].join("\n");
    case "kotlin":
      return [
        "// Generated by Omega SDK binding codegen. Do not edit by hand.",
        "package dev.futureagi.omega",
        "",
        "object OmegaSdkBindings {",
        "  const val JSON = \"\"\"",
        payload,
        "  \"\"\"",
        "}",
        ""
      ].join("\n");
    case "rust":
      return [
        "// Generated by Omega SDK binding codegen. Do not edit by hand.",
        `pub const OMEGA_SDK_BINDINGS_JSON: &str = r#"${payload}"#;`,
        ""
      ].join("\n");
    case "dotnet":
      return [
        "// Generated by Omega SDK binding codegen. Do not edit by hand.",
        "namespace FutureAgi.Omega;",
        "",
        "public static class OmegaSdkBindings",
        "{",
        "    public const string Json = \"\"\"",
        payload,
        "    \"\"\";",
        "}",
        ""
      ].join("\n");
  }
}

function unique<T extends string>(values: readonly T[]): readonly T[] {
  return [...new Set(values)];
}
