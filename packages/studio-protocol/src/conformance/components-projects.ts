import { STUDIO_PROJECT_LIMITS, STUDIO_PROJECT_NAME_PATTERN, STUDIO_PROJECT_PROTOCOL } from "../project.js";
import type { StudioJsonSchema } from "./json-schema.js";

const ref = (name: string): StudioJsonSchema => ({ $ref: `#/components/schemas/${name}` });
const text: StudioJsonSchema = { type: "string", minLength: 1 };
const object = (properties: Record<string, StudioJsonSchema>, optional: string[] = []): StudioJsonSchema => ({
  type: "object", properties, required: Object.keys(properties).filter((name) => !optional.includes(name)), additionalProperties: false
});
const nullable = (schema: StudioJsonSchema): StudioJsonSchema => ({ anyOf: [schema, { type: "null" }] });
const protocol: StudioJsonSchema = { const: STUDIO_PROJECT_PROTOCOL };
const name: StudioJsonSchema = { type: "string", pattern: STUDIO_PROJECT_NAME_PATTERN };
const description: StudioJsonSchema = { type: "string", minLength: 1, maxLength: STUDIO_PROJECT_LIMITS.description };
export const STUDIO_PROJECT_COMPONENT_SCHEMAS: Readonly<Record<string, StudioJsonSchema>> = {
  StudioTracingProjectCreateRequest: object({ name, description: nullable(description) }, ["description"]),
  StudioTracingProjectUpdateRequest: {
    ...object({ name, description: nullable(description) }, ["name", "description"]),
    description: "At least one of name and description; a null description clears it."
  },
  StudioTracingProject: {
    ...object({
      protocol, id: text, name, description: nullable(description), createdAt: text, actor: text,
      runCount: { anyOf: [{ type: "integer", minimum: 0 }, { type: "null" }], description: "The runs recorded into the tracing project; null for a caller whose runs are filter-scoped." },
      lastRunAt: { anyOf: [text, { type: "null" }], description: "When the newest of those runs was created; null with none, and for a caller whose runs are filter-scoped." }
    }),
    description: "A tracing project: a named group runs are recorded into. Fields never set are null."
  },
  StudioTracingProjectCreated: object({ protocol, project: ref("StudioTracingProject") }),
  StudioTracingProjectList: object({ protocol, items: { type: "array", items: ref("StudioTracingProject") }, nextCursor: nullable({ type: "string", minLength: 1 }) }),
  StudioTracingProjectDeleted: object({ protocol, id: text, deleted: { const: true }, restoreUntil: { type: "string", format: "date-time" } }, ["restoreUntil"])
};
