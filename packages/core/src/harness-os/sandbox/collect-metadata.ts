import type { CollectArtifactsOptions } from "./types.js";

/** The metadata a provider records on one collected artifact (internal helper shared by the providers). */
export function collectedArtifactMetadata(
  workspaceId: string,
  relativePath: string,
  options: CollectArtifactsOptions
): Record<string, string> {
  return {
    workspaceId,
    relativePath,
    ...(typeof options.label === "string" && options.label.length > 0 ? { sourceLabel: options.label } : {})
  };
}
