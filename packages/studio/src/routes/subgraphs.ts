// `GET /studio/v1/entries/{entryId}/subgraphs[/{namespace}]?recurse=`: the nested `workflow` and `map` graphs
// of an entry, each addressed by the namespaced node id the graph route gives at full xray. A child workflow
// declares no input, output, config or context schema (those are null); its state schema is derived from the
// `state.channels` it declares. `getEntrySchemas` is unchanged and still answers `state: null` for the entry.

import type { AgentWorkflow, JsonObject, JsonValue } from "@omega/core";
import { bridgeTopology, isBridgeWorkflow, type BridgeTopologyGroup } from "@omega/studio-adapter-bridge";
import {
  StudioProtocolError, STUDIO_SUBGRAPHS_PROTOCOL, type StudioEntrySubgraphs, type StudioSubgraph, type StudioSubgraphStateSchema
} from "@omega/studio-protocol";
import { decodePathSegment } from "../http/body.js";
import { childGraphOf, namespacedId, STUDIO_MAX_XRAY_DEPTH } from "../graph/xray.js";
import { ownField, setOwn } from "../own-fields.js";
import type { StudioEntryBody } from "../project/types.js";
import { entryFromRoute, loadedEntryFromRoute } from "./entry-lookup.js";
import type { StudioRoute, StudioRouteContext } from "./route.js";
import { studioToolSchemas } from "./schemas.js";

const CHANNEL_TYPES: Readonly<Record<string, JsonObject>> = {
  append: { type: "array" }, messages: { type: "array" }, merge: { type: "object" }, sum: { type: "number" }, last: {}
};

/** A JSON Schema for the child's declared state channels, or null when it declares none. */
function stateSchemaOf(workflow: AgentWorkflow): StudioSubgraphStateSchema | null {
  const channels = workflow.state === undefined ? undefined : ownField(workflow.state, "channels");
  if (channels === undefined || channels === null || typeof channels !== "object") return null;
  const properties = Object.create(null) as Record<string, JsonObject>;
  for (const name of Object.keys(channels)) {
    const channel = ownField(channels, name) as { reducer?: unknown; default?: JsonValue } | undefined;
    const reducer = channel === undefined ? undefined : ownField(channel, "reducer");
    const base = typeof reducer === "string" && Object.hasOwn(CHANNEL_TYPES, reducer) ? CHANNEL_TYPES[reducer]! : {};
    const declared = channel === undefined ? undefined : ownField(channel, "default");
    setOwn(properties, name, declared === undefined ? { ...base } : { ...base, default: declared });
  }
  return { source: "workflow", schema: { type: "object", properties } as JsonObject };
}

/** A bridged Python LangGraph entry's compiled subgraphs, from the groups its description drew, in walk order. */
function walkBridgeSubgraphs(workflow: AgentWorkflow): StudioSubgraph[] {
  if (!isBridgeWorkflow(workflow) || workflow.metadata?.bridgeFramework !== "langgraph") return [];
  const out: StudioSubgraph[] = [];
  const declared = (schema: JsonObject | undefined): StudioSubgraphStateSchema | null => (schema === undefined ? null : { source: "langgraph", schema });
  const visit = (groups: readonly BridgeTopologyGroup[] | undefined, parent: string | null): void => {
    for (const group of groups ?? []) {
      const name = parent === null ? group.id : group.id.slice(parent.length + 1);
      out.push({
        namespace: group.id, parentNamespace: parent, workflowId: group.id, name, mode: "workflow",
        schemas: {
          input: declared(group.schemas?.input), output: declared(group.schemas?.output), state: declared(group.schemas?.state),
          config: declared(group.schemas?.config), context: declared(group.schemas?.context)
        },
        tools: []
      });
      visit(group.groups, group.id);
    }
  };
  visit(bridgeTopology(workflow.metadata.bridgeGraph)?.groups, null);
  return out;
}

/** Every nested graph in walk order, with the namespace of its parent, down to the xray depth cap. */
function walkSubgraphs(body: StudioEntryBody): StudioSubgraph[] {
  const out: StudioSubgraph[] = [];
  const seen = new Set<string>();
  const visit = (workflow: AgentWorkflow, parent: string | null, depth: number): void => {
    for (const node of workflow.nodes) {
      const child = childGraphOf(node);
      if (child === undefined) continue;
      const namespace = namespacedId(parent, node.id);
      if (seen.has(namespace)) continue; // a collision the graph route reports as an issue is never merged here
      seen.add(namespace);
      const toolNodes = child.nodes.filter((inner) => inner.kind === "tool").map((inner) => ({ id: namespacedId(namespace, inner.id), config: inner.config }));
      out.push({
        namespace, parentNamespace: parent, workflowId: child.id, name: child.name, mode: node.kind === "map" ? "map" : "workflow",
        schemas: { input: null, output: null, state: stateSchemaOf(child), config: null, context: null },
        tools: studioToolSchemas(body.tools, toolNodes).filter((tool) => tool.nodeIds.length > 0)
      });
      if (depth < STUDIO_MAX_XRAY_DEPTH) visit(child, namespace, depth + 1);
    }
  };
  if (body.workflow !== undefined) visit(body.workflow, null, 0);
  if (body.workflow !== undefined && out.length === 0) return walkBridgeSubgraphs(body.workflow);
  return out;
}

function recurseOf(context: StudioRouteContext): boolean {
  const query = context.url.searchParams;
  for (const field of query.keys()) {
    const values = query.getAll(field);
    if (field !== "recurse" || values.length !== 1 || (values[0] !== "true" && values[0] !== "false")) {
      throw new StudioProtocolError("invalid_request", `Invalid subgraphs parameter ${field}`, 400, { field });
    }
  }
  return query.get("recurse") === "true";
}

function respond(context: StudioRouteContext, namespaceSegment: string | undefined): void {
  entryFromRoute(context);
  const namespace = namespaceSegment === undefined ? undefined : decodePathSegment(namespaceSegment, "namespace");
  const recurse = recurseOf(context);
  const { entry, body } = loadedEntryFromRoute(context);
  const all = walkSubgraphs(body);
  let subgraphs: StudioSubgraph[];
  if (namespace === undefined) {
    subgraphs = recurse ? all : all.filter((item) => item.parentNamespace === null);
  } else {
    const root = all.find((item) => item.namespace === namespace);
    if (root === undefined) {
      throw new StudioProtocolError("subgraph_not_found", "The entry has no subgraph with this namespace", 404, { entryId: entry.id, namespace });
    }
    // Descendants are found through the parent links, never by comparing id prefixes (a node id may hold ":").
    const included = new Set([root.namespace]);
    subgraphs = all.filter((item) => {
      if (item === root) return true;
      if (recurse && item.parentNamespace !== null && included.has(item.parentNamespace)) { included.add(item.namespace); return true; }
      return false;
    });
  }
  context.reply.json(200, { protocol: STUDIO_SUBGRAPHS_PROTOCOL, entryId: entry.id, subgraphs } satisfies StudioEntrySubgraphs);
}

export const subgraphsRoutes: readonly StudioRoute[] = [
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/subgraphs", group: "api", operationId: "getEntrySubgraphs",
    handle: (context) => respond(context, undefined)
  },
  {
    method: "GET", path: "/studio/v1/entries/{entryId}/subgraphs/{namespace}", group: "api", operationId: "getEntrySubgraph",
    handle: (context) => respond(context, Object.hasOwn(context.params, "namespace") ? context.params["namespace"] : "")
  }
];
