import { STUDIO_RUN_SHARE_LIMITS, STUDIO_RUN_SHARE_PROTOCOL } from "../run-share.js";
import { STUDIO_TRACE_TREE_COMPONENT_SCHEMAS } from "../trace-tree.js";
import type { StudioJsonSchema } from "./json-schema.js";

const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const text: StudioJsonSchema = { type: "string", minLength: 1 };
const object = (properties: Record<string, StudioJsonSchema>, optional: string[] = []): StudioJsonSchema => ({
  type: "object", properties, required: Object.keys(properties).filter((name) => !optional.includes(name)), additionalProperties: false
});
const protocol: StudioJsonSchema = { const: STUDIO_RUN_SHARE_PROTOCOL };
const nullable = (schema: StudioJsonSchema): StudioJsonSchema => ({ anyOf: [schema, { type: "null" }] });
const base = { id: text, runId: text, expiresAt: text, createdAt: text, actor: text };
/** The trace tree as a public share shows it: the tree's schema without the run's id (a share names no run, thread or trace). */
function publicTree(): StudioJsonSchema {
  const tree = STUDIO_TRACE_TREE_COMPONENT_SCHEMAS.StudioTraceTree as { required: string[]; properties: Record<string, StudioJsonSchema> } & StudioJsonSchema;
  const { runId: _runId, ...properties } = tree.properties;
  return { ...tree, required: tree.required.filter((name) => name !== "runId"), properties };
}
/** The OpenAPI component schemas of the run share bodies and answers. */
export const STUDIO_RUN_SHARE_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioRunShareRequest: object({ expiresInDays: { type: "integer", minimum: STUDIO_RUN_SHARE_LIMITS.minDays, maximum: STUDIO_RUN_SHARE_LIMITS.maxDays } }, ["expiresInDays"]),
  StudioRunShare: object({ ...base, url: { type: "null" } }),
  StudioRunShareIssued: object({ ...base, url: nullable(text), token: nullable(text) }),
  StudioRunShareCreated: object({ protocol, share: ref("StudioRunShareIssued") }),
  StudioRunShareStatus: object({ protocol, share: nullable(ref("StudioRunShare")) }),
  StudioRunShareList: object({ protocol, items: { type: "array", items: ref("StudioRunShare") }, nextCursor: nullable(text) }),
  StudioRunShareRevoked: object({ protocol, runId: text, revoked: { const: true } }),
  StudioSharedRunTree: publicTree(),
  StudioSharedRun: object({ protocol, run: ref("StudioSharedRunTree"), sharedAt: text, expiresAt: text })
};
