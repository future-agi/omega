import type { JsonObject } from "@omega/core";

export type ChatWorkflowTaskTreeLane = "researcher" | "coder" | "society" | "direct";

export interface ChatWorkflowTaskTreeLaneMix {
  readonly nodeCount: number;
  readonly lanes: readonly ChatWorkflowTaskTreeLane[];
  readonly researcherLaneCount: number;
  readonly coderLaneCount: number;
  readonly societyLaneCount: number;
  readonly directLaneCount: number;
  readonly backgroundLaneCount: number;
  readonly fullOrganismLaneMix: boolean;
}

export interface WorkflowTaskTreeLaneMixNodeLike {
  readonly lane?: string;
  readonly executionLane?: string;
}

export interface WorkflowTaskTreeLaneMixSummaryOptions {
  readonly prefix?: string | false;
  readonly separator?: string;
}

export function formatWorkflowTaskTreeLaneMixSummary(
  laneMix: ChatWorkflowTaskTreeLaneMix,
  options: WorkflowTaskTreeLaneMixSummaryOptions = {},
): string {
  const separator = options.separator ?? "; ";
  const summary = [
    `background ${laneMix.backgroundLaneCount}`,
    `society ${laneMix.societyLaneCount}`,
    `direct ${laneMix.directLaneCount}`,
    `nodes ${laneMix.nodeCount}`,
    `full mix ${laneMix.fullOrganismLaneMix ? "yes" : "no"}`,
  ].join(separator);
  if (options.prefix === false) {
    return summary;
  }
  return `${options.prefix ?? "lanes:"} ${summary}`;
}

export function formatWorkflowTaskTreeLaneMixHudLabel(
  laneMix: ChatWorkflowTaskTreeLaneMix,
): string {
  if (laneMix.fullOrganismLaneMix) {
    return `${laneMix.nodeCount} steps`;
  }
  return `${laneMix.backgroundLaneCount} background · ${laneMix.societyLaneCount} team · ${laneMix.directLaneCount} direct`;
}

export function workflowTaskTreeLaneMixFromJsonObjects(
  values: readonly JsonObject[],
): ChatWorkflowTaskTreeLaneMix | undefined {
  for (const value of values) {
    const laneMix = workflowTaskTreeLaneMixFromNodes(jsonNodeLikeList(value));
    if (laneMix !== undefined) {
      return laneMix;
    }
  }
  return undefined;
}

export function workflowTaskTreeLaneMixFromNodes(
  nodes: readonly WorkflowTaskTreeLaneMixNodeLike[] | undefined,
): ChatWorkflowTaskTreeLaneMix | undefined {
  const lanes = nodes?.flatMap((node) => {
    const lane = taskTreeLaneField(node.lane) ?? taskTreeLaneField(node.executionLane);
    return lane !== undefined ? [lane] : [];
  }) ?? [];
  if (lanes.length === 0) {
    return undefined;
  }
  const researcherLaneCount = countLane(lanes, "researcher");
  const coderLaneCount = countLane(lanes, "coder");
  const societyLaneCount = countLane(lanes, "society");
  const directLaneCount = countLane(lanes, "direct");
  const backgroundLaneCount = researcherLaneCount + coderLaneCount;
  return {
    nodeCount: lanes.length,
    lanes: [...new Set(lanes)],
    researcherLaneCount,
    coderLaneCount,
    societyLaneCount,
    directLaneCount,
    backgroundLaneCount,
    fullOrganismLaneMix: backgroundLaneCount > 0 && societyLaneCount > 0 && directLaneCount > 0,
  };
}

export function workflowTaskTreePartialLaneMixAction(
  laneMix: ChatWorkflowTaskTreeLaneMix | undefined,
): string | undefined {
  if (laneMix === undefined || laneMix.fullOrganismLaneMix) {
    return undefined;
  }
  const missing = [
    ...(laneMix.backgroundLaneCount === 0 ? ["background"] : []),
    ...(laneMix.societyLaneCount === 0 ? ["society"] : []),
    ...(laneMix.directLaneCount === 0 ? ["direct"] : []),
  ];
  if (missing.length === 0) {
    return undefined;
  }
  return "Lane mix is partial (" +
    formatWorkflowTaskTreeLaneMixSummary(laneMix, { prefix: false }) +
    `); do not claim full Omega organism lane coverage until ${formatMissingLaneLabels(missing)} ` +
    "lane evidence is present or explicitly out of scope.";
}

function jsonNodeLikeList(value: JsonObject): readonly WorkflowTaskTreeLaneMixNodeLike[] | undefined {
  const nodes = value.nodes;
  if (!Array.isArray(nodes)) {
    return undefined;
  }
  const nodeLikes = nodes.flatMap((node) => {
    if (!isJsonObjectValue(node)) {
      return [];
    }
    const lane = stringField(node, "lane");
    const executionLane = stringField(node, "executionLane");
    return [{
      ...(lane !== undefined ? { lane } : {}),
      ...(executionLane !== undefined ? { executionLane } : {}),
    }];
  });
  return nodeLikes.length > 0 ? nodeLikes : undefined;
}

function taskTreeLaneField(value: string | undefined): ChatWorkflowTaskTreeLane | undefined {
  if (value === "researcher" || value === "coder" || value === "society" || value === "direct") {
    return value;
  }
  return undefined;
}

function countLane(lanes: readonly ChatWorkflowTaskTreeLane[], lane: ChatWorkflowTaskTreeLane): number {
  return lanes.filter((candidate) => candidate === lane).length;
}

function formatMissingLaneLabels(labels: readonly string[]): string {
  if (labels.length <= 1) {
    return labels[0] ?? "missing";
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
