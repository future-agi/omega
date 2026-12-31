// `GET /studio/v1/entries/{entryId}/schemas`: the input schema the manifest declares, an agent's
// structured-output schema, and each carried tool's argument schema with the nodes that call it.
// Omega workflows declare no output or state schema; those are null. What omega.studio.json declares for an entry's run
// context (`contextSchema`) and its nodes' settings (`configurable`) is its context and config schema. A LangGraph bridge entry serves
// the graph's own input, output, state and config schemas as its process described them, and its run
// context schema, all with source "langgraph" (null for any it did not describe).

import type { AgentWorkflowNode, JsonObject } from "@omega/core";
import { STUDIO_SCHEMAS_PROTOCOL, type StudioDeclaredSchema, type StudioEntrySchemas, type StudioToolSchema } from "@omega/studio-protocol";
import type { StudioEntryBody, StudioGraphSchemas, StudioProjectEntry } from "../project/types.js";
import { expandStudioGraph, STUDIO_MAX_XRAY_DEPTH } from "../graph/xray.js";
import { loadedEntryFromRoute } from "./entry-lookup.js";
import type { StudioRoute } from "./route.js";

export function studioEntrySchemas(entry: StudioProjectEntry, body: StudioEntryBody): StudioEntrySchemas {
  const toolNodes = body.workflow === undefined
    ? []
    : expandStudioGraph(body.workflow, STUDIO_MAX_XRAY_DEPTH, () => "").nodes.filter((node) => node.kind === "tool");
  const graph = langGraphSchemas(entry);
  const declared = (schema: JsonObject | undefined): StudioDeclaredSchema | null =>
    schema === undefined ? null : { source: "langgraph", schema };
  const input = graph?.input === undefined ? undefined : declared(graph.input);
  return {
    protocol: STUDIO_SCHEMAS_PROTOCOL,
    entryId: entry.id,
    input: input ?? (entry.inputSchema === undefined ? null : { source: "manifest", schema: entry.inputSchema }),
    output: graph !== undefined ? declared(graph.output) : body.outputSchema === undefined ? null : { source: "agent", schema: body.outputSchema },
    state: graph === undefined ? null : declared(graph.state),
    ...(graph === undefined ? manifestSettings(entry) : { config: declared(graph.config), context: declared(entry.presetDeclarations?.contextSchema) }),
    tools: studioToolSchemas(body.tools, toolNodes)
  };
}

/** The config and context schemas the manifest declares for an entry; a schema it does not declare is left out. */
function manifestSettings(entry: StudioProjectEntry): Pick<StudioEntrySchemas, "config" | "context"> {
  const { configurable, contextSchema } = entry.presetDeclarations ?? {};
  return {
    ...(configurable === undefined ? {} : { config: { source: "manifest", schema: { type: "object", properties: { ...configurable } } } }),
    ...(contextSchema === undefined ? {} : { context: { source: "manifest", schema: contextSchema } })
  };
}

/** Each carried tool's argument schema with the ids of the given tool nodes that call it. */
export function studioToolSchemas(
  tools: StudioEntryBody["tools"], toolNodes: readonly { readonly id: string; readonly config?: AgentWorkflowNode["config"] | null }[]
): StudioToolSchema[] {
  return tools.map((tool) => ({
    name: tool.name,
    description: tool.description,
    input: tool.inputSchema,
    nodeIds: toolNodes.filter((node) => node.config?.tool === tool.name).map((node) => node.id)
  }));
}

/** A LangGraph bridge entry's described schemas (own fields only; empty when it described none), else undefined. */
type GraphSchemaFields = { readonly [name in keyof StudioGraphSchemas]-?: JsonObject | undefined };
function langGraphSchemas(entry: StudioProjectEntry): GraphSchemaFields | undefined {
  if (entry.kind !== "bridge" || entry.framework !== "langgraph") return undefined;
  const schemas = Object.hasOwn(entry, "graphSchemas") ? entry.graphSchemas : undefined;
  if (schemas === undefined) return { input: undefined, output: undefined, state: undefined, config: undefined };
  const own = (name: keyof StudioGraphSchemas): JsonObject | undefined => Object.hasOwn(schemas, name) ? schemas[name] : undefined;
  return { input: own("input"), output: own("output"), state: own("state"), config: own("config") };
}

export const schemasRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/schemas", group: "api", operationId: "getEntrySchemas",
    handle: (context) => {
      const { entry, body } = loadedEntryFromRoute(context);
      context.reply.json(200, studioEntrySchemas(entry, body));
    }
  }
];
