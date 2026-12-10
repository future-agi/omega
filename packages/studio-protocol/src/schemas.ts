// The schemas of one entry (`GET /studio/v1/entries/{entryId}/schemas`), only as declared: the input
// schema from the manifest, an agent's structured-output schema, each carried tool's argument schema.
// Omega workflows declare no output or state schema, so those are `null`, never invented. A LangGraph
// bridge entry serves the graph's own input, output, state, config and context schemas (source "langgraph").

import type { JsonObject } from "./json.js";

export const STUDIO_SCHEMAS_PROTOCOL = "studio-schemas/1" as const;

export interface StudioDeclaredSchema {
  /** Where the schema was declared: the manifest, an agent, or a LangGraph graph (as its bridge process described it). */
  readonly source: "manifest" | "agent" | "langgraph";
  readonly schema: JsonObject;
}

export interface StudioToolSchema {
  readonly name: string;
  readonly description: string;
  readonly input: JsonObject;
  /** Ids (namespaced) of the tool nodes that call it; agents may call it too. */
  readonly nodeIds: readonly string[];
}

export interface StudioEntrySchemas {
  readonly protocol: typeof STUDIO_SCHEMAS_PROTOCOL;
  readonly entryId: string;
  readonly input: StudioDeclaredSchema | null;
  readonly output: StudioDeclaredSchema | null;
  readonly state: StudioDeclaredSchema | null;
  /** A LangGraph bridge entry's config schema (null when it describes none); absent for other entries. */
  readonly config?: StudioDeclaredSchema | null;
  /** A LangGraph bridge entry's run context schema (null when it declares none); absent for other entries. */
  readonly context?: StudioDeclaredSchema | null;
  readonly tools: readonly StudioToolSchema[];
}
