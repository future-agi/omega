import type { ChatTaskPlanNode } from "./task-tree-tool.js";

export function appendUnique(existing: readonly string[], additions: readonly string[]): readonly string[] {
  const next = [...existing];
  for (const addition of additions) {
    if (!next.includes(addition)) {
      next.push(addition);
    }
  }
  return next;
}

export function nodeMatchesText(node: ChatTaskPlanNode, patterns: readonly RegExp[]): boolean {
  const text = [
    node.id,
    node.title,
    node.objective,
    node.role,
    node.lane,
    ...node.successCriteria,
    ...node.expectedEvidence,
  ].join("\n");
  return patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(text);
  });
}

export function hasEnvironmentCapability(input: {
  readonly environmentSnapshot: string | undefined;
  readonly patterns: readonly RegExp[];
}): boolean {
  const snapshot = input.environmentSnapshot ?? "";
  return input.patterns.some((pattern) => {
    pattern.lastIndex = 0;
    return pattern.test(snapshot);
  });
}

export function hasTaskPattern(task: string, pattern: RegExp): boolean {
  pattern.lastIndex = 0;
  return pattern.test(task);
}

export function hasTaskPlanDependencyCycle(nodes: readonly ChatTaskPlanNode[]): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const visiting = new Set<string>();
  const visited = new Set<string>();

  function visit(id: string): boolean {
    if (visiting.has(id)) {
      return true;
    }
    if (visited.has(id)) {
      return false;
    }
    visiting.add(id);
    const node = byId.get(id);
    const cyclic = node?.dependsOn.some((dependency) => visit(dependency)) ?? false;
    visiting.delete(id);
    visited.add(id);
    return cyclic;
  }

  return nodes.some((node) => visit(node.id));
}

export function terminalInsertedEvidenceDependencies(
  nodes: readonly ChatTaskPlanNode[],
  insertedEvidenceIds: readonly string[],
): readonly string[] {
  const inserted = new Set(insertedEvidenceIds);
  const dependedOnByInserted = new Set<string>();
  for (const node of nodes) {
    if (!inserted.has(node.id)) {
      continue;
    }
    for (const dependency of node.dependsOn) {
      if (inserted.has(dependency)) {
        dependedOnByInserted.add(dependency);
      }
    }
  }
  return insertedEvidenceIds.filter((id) => !dependedOnByInserted.has(id));
}

export function nodeDependsOn(nodes: readonly ChatTaskPlanNode[], startId: string, targetId: string): boolean {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const seen = new Set<string>();
  const pending = [startId];
  while (pending.length > 0) {
    const id = pending.pop();
    if (id === undefined || seen.has(id)) {
      continue;
    }
    if (id === targetId) {
      return true;
    }
    seen.add(id);
    const node = byId.get(id);
    if (node !== undefined) {
      pending.push(...node.dependsOn);
    }
  }
  return false;
}

export function dependencyCoveredBy(
  nodes: readonly ChatTaskPlanNode[],
  dependencies: readonly string[],
  prerequisite: string,
): boolean {
  return dependencies.some((dependency) =>
    dependency === prerequisite || nodeDependsOn(nodes, dependency, prerequisite),
  );
}

export function terminalNodeIds(nodes: readonly ChatTaskPlanNode[]): readonly string[] {
  const dependedOn = new Set(nodes.flatMap((node) => node.dependsOn));
  return nodes
    .filter((node) => !dependedOn.has(node.id))
    .map((node) => node.id);
}

export function nonFinalDependenciesForFinalNodes(
  nodes: readonly ChatTaskPlanNode[],
  finalDependencyIds: readonly string[],
  finalNodeIds: ReadonlySet<string>,
): readonly string[] {
  const byId = new Map(nodes.map((node) => [node.id, node]));
  const dependencies: string[] = [];
  const seen = new Set<string>();
  const pending = [...finalDependencyIds];
  while (pending.length > 0) {
    const id = pending.shift();
    if (id === undefined || seen.has(id)) {
      continue;
    }
    seen.add(id);
    const node = byId.get(id);
    if (node !== undefined && finalNodeIds.has(id)) {
      pending.push(...node.dependsOn);
      continue;
    }
    if (!finalNodeIds.has(id) && !dependencies.includes(id)) {
      dependencies.push(id);
    }
  }
  return dependencies;
}

export function uniqueNodeId(nodes: readonly ChatTaskPlanNode[], preferred: string): string {
  const ids = new Set(nodes.map((node) => node.id));
  if (!ids.has(preferred)) {
    return preferred;
  }
  for (let index = 2; index <= 8; index += 1) {
    const next = `${preferred}-${index}`;
    if (!ids.has(next)) {
      return next;
    }
  }
  return `${preferred}-${nodes.length + 1}`;
}
