import type { JsonObject } from "@omega/core";

export type ChatWorkflowTaskTreeOrganLabel =
  | "external research"
  | "runtime organs"
  | "capability map"
  | "connector apps";

export interface ChatWorkflowTaskTreeOrganCoverage {
  readonly coveredNodeCount: number;
  readonly coveredOrgans: readonly ChatWorkflowTaskTreeOrganLabel[];
  readonly externalResearchNodeCount: number;
  readonly runtimeOrganNodeCount: number;
  readonly capabilityMapNodeCount: number;
  readonly connectorAppNodeCount?: number;
  readonly fullStackOrganCoverage: boolean;
}

export interface WorkflowTaskTreeOrganCoverageNodeLike {
  readonly id?: string;
  readonly title?: string;
  readonly objective?: string;
  readonly role?: string;
  readonly lane?: string;
  readonly successCriteria?: readonly string[];
  readonly expectedEvidence?: readonly string[];
}

export interface WorkflowTaskTreeOrganCoverageSummaryOptions {
  readonly prefix?: string | false;
  readonly separator?: string;
}

export function formatWorkflowTaskTreeOrganCoverageSummary(
  coverage: ChatWorkflowTaskTreeOrganCoverage,
  options: WorkflowTaskTreeOrganCoverageSummaryOptions = {},
): string {
  const separator = options.separator ?? "; ";
  const summary = [
    `external research ${coverage.externalResearchNodeCount}`,
    `runtime organs ${coverage.runtimeOrganNodeCount}`,
    `capability map ${coverage.capabilityMapNodeCount}`,
    ...(connectorAppNodeCount(coverage) > 0 ? [`connector apps ${connectorAppNodeCount(coverage)}`] : []),
    `covered ${coverage.coveredNodeCount}`,
    `full-stack organs ${coverage.fullStackOrganCoverage ? "yes" : "no"}`,
  ].join(separator);
  if (options.prefix === false) {
    return summary;
  }
  return `${options.prefix ?? "organs:"} ${summary}`;
}

export function formatWorkflowTaskTreeOrganCoverageHudLabel(
  coverage: ChatWorkflowTaskTreeOrganCoverage,
): string {
  const parts = [
    `organs ${coverage.coveredNodeCount}c`,
    ...(coverage.externalResearchNodeCount > 0 ? [`research ${coverage.externalResearchNodeCount}`] : []),
    ...(coverage.runtimeOrganNodeCount > 0 ? [`runtime ${coverage.runtimeOrganNodeCount}`] : []),
    ...(coverage.capabilityMapNodeCount > 0 ? [`cap ${coverage.capabilityMapNodeCount}`] : []),
    ...(connectorAppNodeCount(coverage) > 0 ? [`connectors ${connectorAppNodeCount(coverage)}`] : []),
  ];
  return parts.join(" ");
}

export function workflowTaskTreeOrganCoverageFromJsonObjects(
  values: readonly JsonObject[],
): ChatWorkflowTaskTreeOrganCoverage | undefined {
  for (const value of values) {
    const coverage = workflowTaskTreeOrganCoverageFromNodes(jsonNodeLikeList(value));
    if (coverage !== undefined) {
      return coverage;
    }
  }
  return undefined;
}

export function workflowTaskTreeOrganCoverageFromNodes(
  nodes: readonly WorkflowTaskTreeOrganCoverageNodeLike[] | undefined,
): ChatWorkflowTaskTreeOrganCoverage | undefined {
  if (nodes === undefined || nodes.length === 0) {
    return undefined;
  }
  const nodeTexts = nodes.map(taskTreeNodeText);
  const externalResearchNodeIndexes = matchingNodeIndexes(nodeTexts, EXTERNAL_RESEARCH_NODE_PATTERNS);
  const runtimeOrganNodeIndexes = matchingNodeIndexes(nodeTexts, RUNTIME_ORGAN_NODE_PATTERNS);
  const connectorAppNodeIndexes = matchingNodeIndexes(nodeTexts, CONNECTOR_APP_NODE_PATTERNS);
  const connectorAppNodeIndexSet = new Set(connectorAppNodeIndexes);
  const capabilityMapNodeIndexes = uniqueNodeIndexes([
    ...matchingNodeIndexes(nodeTexts, CAPABILITY_MAP_NODE_PATTERNS),
    ...memoryStewardCapabilityNodeIndexes(nodes, connectorAppNodeIndexSet),
  ]);
  const externalResearchNodeCount = externalResearchNodeIndexes.length;
  const runtimeOrganNodeCount = runtimeOrganNodeIndexes.length;
  const capabilityMapNodeCount = capabilityMapNodeIndexes.length;
  const connectorAppNodeCountValue = connectorAppNodeIndexes.length;
  const coveredOrgans: ChatWorkflowTaskTreeOrganLabel[] = [
    ...(externalResearchNodeCount > 0 ? ["external research" as const] : []),
    ...(runtimeOrganNodeCount > 0 ? ["runtime organs" as const] : []),
    ...(capabilityMapNodeCount > 0 ? ["capability map" as const] : []),
    ...(connectorAppNodeCountValue > 0 ? ["connector apps" as const] : []),
  ];
  if (coveredOrgans.length === 0) {
    return undefined;
  }
  return {
    coveredNodeCount: new Set([
      ...externalResearchNodeIndexes,
      ...runtimeOrganNodeIndexes,
      ...capabilityMapNodeIndexes,
      ...connectorAppNodeIndexes,
    ]).size,
    coveredOrgans,
    externalResearchNodeCount,
    runtimeOrganNodeCount,
    capabilityMapNodeCount,
    ...(connectorAppNodeCountValue > 0 ? { connectorAppNodeCount: connectorAppNodeCountValue } : {}),
    fullStackOrganCoverage: externalResearchNodeCount > 0 && runtimeOrganNodeCount > 0,
  };
}

export function workflowTaskTreePartialOrganCoverageAction(
  coverage: ChatWorkflowTaskTreeOrganCoverage | undefined,
): string | undefined {
  if (coverage === undefined || coverage.fullStackOrganCoverage) {
    return undefined;
  }
  const missing = [
    ...(coverage.externalResearchNodeCount === 0 ? ["external research"] : []),
    ...(coverage.runtimeOrganNodeCount === 0 ? ["runtime organs"] : []),
  ];
  if (missing.length === 0) {
    return undefined;
  }
  return "Organ coverage is partial (" +
    formatWorkflowTaskTreeOrganCoverageSummary(coverage, { prefix: false }) +
    `); do not claim full-stack Omega organism coverage until ${formatMissingOrganLabels(missing)} ` +
    "nodes are present or explicitly out of scope.";
}

const EXTERNAL_RESEARCH_NODE_PATTERNS = [
  /^external-research$/imu,
  /\bexternal[- ]research\b/imu,
  /\bweb[_-]?(?:search|fetch)\b/imu,
  /\bexternal context\b/imu,
  /\bcurrent docs?\b/imu,
] as const;

const RUNTIME_ORGAN_NODE_PATTERNS = [
  /^runtime-organs$/imu,
  /\bruntime[- ]organs?\b/imu,
  /framework\/tool[- ]forge/imu,
  /\btool[- ]forge\b/imu,
  /\bforge_tool\b/imu,
  /\bimprove_tool\b/imu,
  /\brealtime(?:\/session| attachments?| channels?| notifications?)\b/imu,
  /\bsession[- ]continuity\b/imu,
] as const;

const CAPABILITY_MAP_NODE_PATTERNS = [
  /^capabilities$/imu,
  /\bcapability stack\b/imu,
  /\bcapability map\b/imu,
] as const;

const CONNECTOR_APP_NODE_PATTERNS = [
  /\bconnector app[- ]tools?\b/imu,
  /\bconnector app[- ]tool map\b/imu,
  /\bapp-specific connector tools?\b/imu,
  /\bvisible app-specific connector tools?\b/imu,
  /\bcanonical connector ids?\b/imu,
] as const;

const MEMORY_STEWARD_CAPABILITY_PATTERNS = [
  /\bmemory[_-]?steward\b/imu,
] as const;

function connectorAppNodeCount(coverage: ChatWorkflowTaskTreeOrganCoverage): number {
  return coverage.connectorAppNodeCount ?? 0;
}

function jsonNodeLikeList(value: JsonObject): readonly WorkflowTaskTreeOrganCoverageNodeLike[] | undefined {
  const nodes = value.nodes;
  if (!Array.isArray(nodes)) {
    return undefined;
  }
  const nodeLikes = nodes.flatMap((node) => {
    if (!isJsonObjectValue(node)) {
      return [];
    }
    return [jsonNodeLike(node)];
  });
  return nodeLikes.length > 0 ? nodeLikes : undefined;
}

function jsonNodeLike(node: JsonObject): WorkflowTaskTreeOrganCoverageNodeLike {
  const id = stringField(node, "id");
  const title = stringField(node, "title");
  const objective = stringField(node, "objective");
  const role = stringField(node, "role");
  const lane = stringField(node, "lane");
  const successCriteria = stringArrayField(node, "successCriteria");
  const expectedEvidence = stringArrayField(node, "expectedEvidence");
  return {
    ...(id !== undefined ? { id } : {}),
    ...(title !== undefined ? { title } : {}),
    ...(objective !== undefined ? { objective } : {}),
    ...(role !== undefined ? { role } : {}),
    ...(lane !== undefined ? { lane } : {}),
    ...(successCriteria.length > 0 ? { successCriteria } : {}),
    ...(expectedEvidence.length > 0 ? { expectedEvidence } : {}),
  };
}

function taskTreeNodeText(node: WorkflowTaskTreeOrganCoverageNodeLike): string {
  return [
    node.id,
    node.title,
    node.objective,
    node.role,
    node.lane,
    ...(node.successCriteria ?? []),
    ...(node.expectedEvidence ?? []),
  ].filter((part): part is string => part !== undefined && part.trim().length > 0).join("\n");
}

function matchingNodeIndexes(nodes: readonly string[], patterns: readonly RegExp[]): readonly number[] {
  return nodes.flatMap((node, index) => nodeMatchesPatterns(node, patterns) ? [index] : []);
}

function memoryStewardCapabilityNodeIndexes(
  nodes: readonly WorkflowTaskTreeOrganCoverageNodeLike[],
  excludedIndexes: ReadonlySet<number>,
): readonly number[] {
  return nodes.flatMap((node, index) => {
    if (excludedIndexes.has(index)) {
      return [];
    }
    const roleText = [node.role, node.lane]
      .filter((part): part is string => part !== undefined && part.trim().length > 0)
      .join("\n");
    return nodeMatchesPatterns(roleText, MEMORY_STEWARD_CAPABILITY_PATTERNS) ? [index] : [];
  });
}

function uniqueNodeIndexes(indexes: readonly number[]): readonly number[] {
  return [...new Set(indexes)].sort((left, right) => left - right);
}

function nodeMatchesPatterns(node: string, patterns: readonly RegExp[]): boolean {
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(node);
  });
}

function formatMissingOrganLabels(labels: readonly string[]): string {
  if (labels.length <= 1) {
    return labels[0] ?? "missing organ";
  }
  return `${labels.slice(0, -1).join(", ")} and ${labels[labels.length - 1]}`;
}

function isJsonObjectValue(value: unknown): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function stringField(value: JsonObject, key: string): string | undefined {
  const field = value[key];
  return typeof field === "string" && field.trim().length > 0 ? field : undefined;
}

function stringArrayField(value: JsonObject, key: string): readonly string[] {
  const field = value[key];
  if (!Array.isArray(field)) {
    return [];
  }
  return field.filter((entry): entry is string => typeof entry === "string" && entry.trim().length > 0);
}
