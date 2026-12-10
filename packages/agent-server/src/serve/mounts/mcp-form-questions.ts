import { isJsonObject, type JsonObject, type StudioInterrupt, type StudioRunView } from "@omega/studio-protocol";

/** Captured with the checkpoint, not supplied by the MCP caller; also validates completed-round replay. */
export interface McpFormQuestion {
  readonly interruptId: string;
  readonly nodeId: string;
  readonly message: string;
  readonly scalar: boolean;
  readonly requestedSchema: JsonObject;
  /** Wait checkpoint identity is separate from the content-derived round id. */
  readonly checkpointId?: string;
  /** Present only for a tool review; null means the tool declares no argument schema. */
  readonly toolSchema?: JsonObject | null;
}
export const APPROVAL_SCHEMA: JsonObject = { type: "object", properties: { approved: { type: "boolean" } },
  required: ["approved"], additionalProperties: false };
const own = (value: object, key: string) => Object.hasOwn(value, key);
function matchesField(value: unknown, schema: JsonObject): boolean {
  if (!own(schema, "type") || (schema.type === "integer" ? typeof value !== "number" || !Number.isInteger(value) : typeof value !== schema.type)) return false;
  if (own(schema, "enum") && Array.isArray(schema.enum) && !schema.enum.some((choice) => choice === value)) return false;
  if (typeof value === "number" && (!Number.isFinite(value) ||
    (own(schema, "minimum") && typeof schema.minimum === "number" && value < schema.minimum) ||
    (own(schema, "maximum") && typeof schema.maximum === "number" && value > schema.maximum))) return false;
  if (typeof value === "string") {
    const length = Array.from(value).length;
    if ((own(schema, "minLength") && typeof schema.minLength === "number" && length < schema.minLength) ||
      (own(schema, "maxLength") && typeof schema.maxLength === "number" && length > schema.maxLength)) return false;
  }
  return true;
}
function fieldSchema(value: unknown): value is JsonObject {
  if (!isJsonObject(value) || !own(value, "type") || typeof value.type !== "string" || !["string", "number", "integer", "boolean"].includes(value.type)) return false;
  const numeric = value.type === "number" || value.type === "integer";
  const allowed = ["type", "title", "description", "default", ...(value.type === "string" ? ["enum", "minLength", "maxLength"] : []),
    ...(numeric ? ["minimum", "maximum"] : [])];
  if (Object.keys(value).some((key) => !allowed.includes(key)) ||
    ["title", "description"].some((key) => own(value, key) && typeof value[key] !== "string")) return false;
  if (own(value, "enum") && (!Array.isArray(value.enum) || value.enum.length === 0 ||
    !value.enum.every((item) => typeof item === "string") || new Set(value.enum).size !== value.enum.length)) return false;
  for (const [min, max] of [["minimum", "maximum"], ["minLength", "maxLength"]] as const) {
    for (const key of [min, max]) if (own(value, key) && (typeof value[key] !== "number" || !Number.isFinite(value[key]) ||
      (key.endsWith("Length") && (!Number.isSafeInteger(value[key]) || (value[key] as number) < 0)))) return false;
    if (own(value, min) && own(value, max) && typeof value[min] === "number" && typeof value[max] === "number" && value[min] > value[max]) return false;
  }
  return !own(value, "default") || matchesField(value.default, value);
}
export function formSchema(schema: unknown): JsonObject | undefined {
  if (!isJsonObject(schema) || !own(schema, "type") || schema.type !== "object" || !own(schema, "properties") || !isJsonObject(schema.properties)) return;
  const fields = Object.keys(schema.properties);
  if (fields.length < 1 || fields.length > 100 || !Object.values(schema.properties).every(fieldSchema) ||
    Object.keys(schema).some((key) => !["type", "properties", "required", "additionalProperties", "title", "description"].includes(key)) ||
    ["title", "description"].some((key) => own(schema, key) && typeof schema[key] !== "string") ||
    (own(schema, "additionalProperties") && typeof schema.additionalProperties !== "boolean")) return;
  if (own(schema, "required") && (!Array.isArray(schema.required) ||
    !schema.required.every((key) => typeof key === "string" && own(schema.properties as JsonObject, key)) ||
    new Set(schema.required).size !== schema.required.length)) return;
  return schema;
}
/** Validate before claiming continuation state, leaving malformed answers retryable. No coercion or defaults. */
export function matchesFormContent(value: unknown, schema: JsonObject): value is JsonObject {
  if (!isJsonObject(value) || !own(schema, "properties")) return false;
  const properties = schema.properties as JsonObject, required = (own(schema, "required") ? schema.required : []) as string[];
  return required.every((key) => own(value, key)) && Object.entries(value).every(([key, field]) =>
    own(properties, key) ? matchesField(field, properties[key] as JsonObject) : !own(schema, "additionalProperties") || schema.additionalProperties !== false);
}
/** Only typed waits at the current waiting checkpoint are eligible, including parallel nodes. */
export function formQuestion(run: StudioRunView, wait: StudioInterrupt): McpFormQuestion | undefined {
  if (!run || !wait || ["status", "id", "entryId", "lastCheckpointId", "checkpoints"].some((key) => !own(run, key)) ||
    ["kind", "status", "runId", "entryId", "checkpointId", "nodeId", "id", "reason", "decisions", "answerSchema"].some((key) => !own(wait, key)) ||
    !Array.isArray(run.checkpoints)) return;
  const checkpoint = run.checkpoints.at(-1);
  if (run.status !== "waiting" || (own(run, "approvals") && run.approvals?.length) || !checkpoint ||
    ["id", "phase", "nextNodeIds"].some((key) => !own(checkpoint, key)) || typeof checkpoint.id !== "string" ||
    checkpoint.id !== run.lastCheckpointId || checkpoint.phase !== "waiting" || !Array.isArray(checkpoint.nextNodeIds)) return;
  if (!wait || wait.kind !== "wait" || wait.status !== "pending" || wait.runId !== run.id || wait.entryId !== run.entryId ||
    wait.checkpointId !== checkpoint.id || !checkpoint.nextNodeIds.includes(wait.nodeId) || typeof wait.nodeId !== "string" || !wait.nodeId.trim() ||
    typeof wait.id !== "string" || !wait.id.trim() || typeof wait.reason !== "string" || !wait.reason.trim() ||
    !Array.isArray(wait.decisions) || wait.decisions.length !== 1 || wait.decisions[0] !== "answer") return;
  const schema = wait.answerSchema === null ? { type: "string" } : wait.answerSchema;
  const scalar = fieldSchema(schema);
  const requestedSchema = scalar ? { type: "object", properties: { response: schema }, required: ["response"], additionalProperties: false } : formSchema(schema);
  // Keep small forms within the existing 64 KiB continuation envelope (which also contains caller arguments).
  if (!requestedSchema || Buffer.byteLength(JSON.stringify(requestedSchema)) > 32_768) return;
  return { interruptId: wait.id, nodeId: wait.nodeId, checkpointId: checkpoint.id, message: wait.reason, scalar, requestedSchema };
}
