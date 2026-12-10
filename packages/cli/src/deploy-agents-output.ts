import type { checkDeployProject, LocalDeployment } from "@omega/agent-server";
import { readForeignSources } from "@omega/studio";
import { cutForDisplay } from "./display-cut.js";

// Keep descriptor strings on one line, with terminal controls escaped as data.
function quote(value: string): string {
  return JSON.stringify(value).replace(/[\u007f-\u009f]/gu,
    (character) => `\\u${character.charCodeAt(0).toString(16).padStart(4, "0")}`);
}

export function foreignGraphLine(graph: ReturnType<typeof readForeignSources>["graphs"][number]): string {
  return `  Foreign graph ${quote(graph.id)} ${quote(graph.language)} ${quote(`${graph.module}:${graph.export}`)} (metadata-only; not runnable)`;
}

/** The lines a deploy prints before it starts: each declared native entry (unless `nativeEntries` is false: a local Docker deploy names
 * its entries in its summary), then each foreign graph the manifest describes. */
export function deployAgentLines(
  project: ReturnType<typeof checkDeployProject>,
  warn: (message: string) => void,
  nativeEntries = true
): string[] {
  const lines = !nativeEntries ? [] : project.entries.map((entry) =>
    `  Declared native entry ${quote(entry.id)} ${quote(entry.kind)} ${quote(entry.module)}`);
  // Init JSON describes native entries, not a LangGraph configuration.
  if (project.source === "manifest") {
    try {
      const { graphs } = readForeignSources(project.manifestPath);
      lines.push(...graphs.map(foreignGraphLine));
    } catch (error) {
      const detail = error instanceof Error ? error.message : "Unknown metadata error";
      warn(`Could not describe foreign sources: ${quote(cutForDisplay(detail, 300))}. Continuing deployment.`);
    }
  }
  return lines;
}

export function describedAgentLines(entries: LocalDeployment["entries"]): string[] {
  return entries.flatMap((entry) => {
    if (!(["framework", "state", "requiredEnv", "optionalEnv"] as const).some((key) => Object.hasOwn(entry, key) && entry[key] !== undefined)) return [];
    return [
      `  Described agent ${quote(entry.id)}` +
        (Object.hasOwn(entry, "framework") && typeof entry.framework === "string" ? ` framework ${quote(entry.framework)}` : "") +
        (!Object.hasOwn(entry, "state") || entry.state === undefined ? "" : ` state tier ${quote(entry.state)}`),
      ...(["requiredEnv", "optionalEnv"] as const).flatMap((key) => !Object.hasOwn(entry, key) || entry[key] === undefined ? [] : [
        `    ${key === "requiredEnv" ? "Required" : "Optional"} env ${entry[key]!.map(quote).join(", ") || "(none declared)"}`
      ])
    ];
  });
}
