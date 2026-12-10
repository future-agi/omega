// Test support: the run events route's check of one notice, in its contract order (parse, protocol, identity, context
// values, schema, semantic rules), against the contract files vendored byte for byte in ./contract (SHA256SUMS holds
// the canonical sums). The schema is checked by a validator for exactly the keywords notice.v1.schema.json uses; any
// other keyword throws, so a schema change can never pass values it did not look at. Tests use it as a stand-in for
// the route: what it accepts, the route accepts.

import { readFileSync } from "node:fs";

const CONTRACT = new URL("./contract/", import.meta.url);

export type ContractSchema = Readonly<Record<string, unknown>>;

/** A vendored contract file's bytes, by its canonical path (`b8/valid/run-interrupted-api.json`). */
export function contractFile(relative: string): Buffer {
  return readFileSync(new URL(relative, CONTRACT));
}

/** The canonical sha256 of every vendored file, by path. */
export function contractSums(): ReadonlyMap<string, string> {
  return new Map(contractFile("SHA256SUMS").toString("utf8").split("\n").filter((line) => line.trim() !== "").map((line) => {
    const [sum, file] = line.split(/\s+/);
    return [file!, sum!];
  }));
}

export const NOTICE_SCHEMA_PATH = "schemas/b8/notice.v1.schema.json";

export function noticeSchema(): ContractSchema {
  return JSON.parse(contractFile(NOTICE_SCHEMA_PATH).toString("utf8")) as ContractSchema;
}

export interface SchemaViolation {
  readonly path: string;
  readonly keyword: string;
}

const KEYWORDS = new Set([
  "$schema", "$id", "$defs", "$ref", "title", "description", "type", "required", "properties", "additionalProperties", "const", "enum",
  "oneOf", "anyOf", "not", "pattern", "minimum", "maximum", "maxLength", "maxProperties", "propertyNames"
]);

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null && !Array.isArray(value);

function typeMatches(type: string, value: unknown): boolean {
  switch (type) {
    case "object": return isObject(value);
    case "array": return Array.isArray(value);
    case "string": return typeof value === "string";
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "boolean": return typeof value === "boolean";
    case "null": return value === null;
    default: throw new Error(`unknown JSON Schema type ${type}`);
  }
}

/** Every way `value` breaks `schema` (draft 2020-12, the subset above); an empty list when it conforms. */
export function validateContractSchema(schema: ContractSchema, value: unknown, root: ContractSchema = schema, path = ""): SchemaViolation[] {
  const out: SchemaViolation[] = [];
  const fail = (keyword: string, at = path) => { out.push({ path: at, keyword }); };
  const unknown = Object.keys(schema).find((key) => !KEYWORDS.has(key));
  if (unknown !== undefined) throw new Error(`unsupported JSON Schema keyword ${unknown} at ${path || "(root)"}`);
  if (typeof schema.$ref === "string") {
    const match = /^#\/\$defs\/([A-Za-z0-9_]+)$/.exec(schema.$ref);
    const defs = root.$defs as Record<string, ContractSchema> | undefined;
    const target = match === null ? undefined : defs?.[match[1]!];
    if (target === undefined) throw new Error(`unresolvable $ref ${schema.$ref}`);
    out.push(...validateContractSchema(target, value, root, path));
  }
  if (schema.type !== undefined) {
    const types = Array.isArray(schema.type) ? schema.type as string[] : [schema.type as string];
    if (!types.some((type) => typeMatches(type, value))) fail("type");
  }
  if (schema.const !== undefined && JSON.stringify(schema.const) !== JSON.stringify(value)) fail("const");
  if (Array.isArray(schema.enum) && !schema.enum.some((item) => JSON.stringify(item) === JSON.stringify(value))) fail("enum");
  if (typeof value === "string") {
    if (typeof schema.pattern === "string" && !new RegExp(schema.pattern, "u").test(value)) fail("pattern");
    if (typeof schema.maxLength === "number" && [...value].length > schema.maxLength) fail("maxLength");
  }
  if (typeof value === "number") {
    if (typeof schema.minimum === "number" && value < schema.minimum) fail("minimum");
    if (typeof schema.maximum === "number" && value > schema.maximum) fail("maximum");
  }
  if (isObject(value)) {
    const properties = (schema.properties ?? {}) as Record<string, ContractSchema>;
    for (const key of (schema.required ?? []) as string[]) if (!Object.hasOwn(value, key)) fail("required", path === "" ? key : `${path}.${key}`);
    if (typeof schema.maxProperties === "number" && Object.keys(value).length > schema.maxProperties) fail("maxProperties");
    for (const [key, item] of Object.entries(value)) {
      const at = path === "" ? key : `${path}.${key}`;
      if (schema.propertyNames !== undefined) {
        const names = validateContractSchema(schema.propertyNames as ContractSchema, key, root, at);
        if (names.length > 0) fail("propertyNames", at);
      }
      const own = properties[key];
      if (own !== undefined) out.push(...validateContractSchema(own, item, root, at));
      else if (schema.additionalProperties === false) fail("additionalProperties", at);
      else if (isObject(schema.additionalProperties)) out.push(...validateContractSchema(schema.additionalProperties, item, root, at));
    }
  }
  const matches = (option: ContractSchema) => validateContractSchema(option, value, root, path).length === 0;
  if (Array.isArray(schema.oneOf) && (schema.oneOf as ContractSchema[]).filter(matches).length !== 1) fail("oneOf");
  if (Array.isArray(schema.anyOf) && !(schema.anyOf as ContractSchema[]).some(matches)) fail("anyOf");
  if (isObject(schema.not) && matches(schema.not)) fail("not");
  return out;
}

/** The route's answer to a notice: 202, or the refusal it gives (the step that refused, the status, the code, the field). */
export type NoticeCheck =
  | { readonly status: 202; readonly step: "accepted" }
  | { readonly status: 400 | 503; readonly step: string; readonly code: string; readonly field?: string };

const TOP_IDENTITY = ["deployment", "organization_id", "workspace_id", "project_id", "relay"];
const RUN_IDENTITY = ["deployment_id", "organization_id", "workspace_id", "project_id"];
const LONE_SURROGATE = /[\ud800-\udbff](?![\udc00-\udfff])|(?<![\ud800-\udbff])[\udc00-\udfff]/;

/** Checks raw notice bytes as the route does, in its order. */
export function checkNoticeBytes(bytes: Uint8Array, schema: ContractSchema = noticeSchema()): NoticeCheck {
  let notice: unknown;
  try {
    if (bytes[0] === 0xef && bytes[1] === 0xbb && bytes[2] === 0xbf) throw new Error("byte order mark");
    notice = JSON.parse(new TextDecoder("utf-8", { fatal: true, ignoreBOM: true }).decode(bytes));
  } catch {
    return { status: 400, step: "parse", code: "invalid_field", field: "" };
  }
  if (!isObject(notice)) return { status: 400, step: "parse", code: "invalid_field", field: "" };
  const major = typeof notice.protocol === "string" ? /^omega-deploy-run-event\/v([1-9][0-9]*)$/.exec(notice.protocol)?.[1] : undefined;
  if ((major !== undefined && major !== "1") || (typeof notice.event === "string" && notice.event !== "run.completed" && notice.event !== "run.failed")) {
    return { status: 503, step: "protocol", code: "protocol_unsupported" };
  }
  const run = isObject(notice.run) ? notice.run : undefined;
  const topIdentity = TOP_IDENTITY.find((key) => Object.hasOwn(notice as object, key));
  if (topIdentity !== undefined) return { status: 400, step: "identity", code: "identity_not_allowed", field: topIdentity };
  const runIdentity = run === undefined ? undefined : RUN_IDENTITY.find((key) => Object.hasOwn(run, key));
  if (runIdentity !== undefined) return { status: 400, step: "identity", code: "identity_not_allowed", field: `run.${runIdentity}` };
  const context = run?.webhook_context;
  if (isObject(context) && Object.entries(context).some(([key, value]) =>
    LONE_SURROGATE.test(key) || (typeof value === "string" && LONE_SURROGATE.test(value)) || (typeof value === "number" && !Number.isFinite(value)))) {
    return { status: 400, step: "context", code: "invalid_field", field: "run.webhook_context" };
  }
  const violations = validateContractSchema(schema, notice);
  if (violations.length > 0) return { status: 400, step: "schema", code: "invalid_field", field: violations[0]!.path };
  return checkNoticeSemantics(notice as Record<string, any>) ?? { status: 202, step: "accepted" };
}

/** The contract's semantic rules, in order, on a notice that passed the schema. */
export function checkNoticeSemantics(notice: Record<string, any>): NoticeCheck | undefined {
  const run = notice.run as Record<string, any>;
  const refuse = (code: string, field: string): NoticeCheck => ({ status: 400, step: "semantic", code, field });
  if ((notice.event === "run.completed") !== (run.status === "succeeded")) return refuse("event_status_mismatch", "event");
  if ((run.error === null) !== (run.status === "succeeded")) return refuse("invalid_field", "run.error");
  const created = Date.parse(run.created_at);
  const ended = Date.parse(run.ended_at);
  if (run.started_at !== null) {
    const started = Date.parse(run.started_at);
    if (created > started) return refuse("invalid_field", "run.started_at");
    if (started > ended) return refuse("invalid_field", "run.ended_at");
  }
  if (created > ended) return refuse("invalid_field", "run.ended_at");
  if (typeof run.webhook === "string" && run.webhook.startsWith("https://")) {
    let url: URL | undefined;
    try { url = new URL(run.webhook); } catch { url = undefined; }
    if (url === undefined || url.username !== "" || url.password !== "" || url.hash !== "" || run.webhook.includes("#")) return refuse("invalid_field", "run.webhook");
  }
  if (run.webhook_context !== null && new TextEncoder().encode(JSON.stringify(run.webhook_context)).length > 1024) {
    return refuse("invalid_field", "run.webhook_context");
  }
  return undefined;
}

/** The fixtures' manifest (b8/fixtures.json): each fixture's file, kind, step and expected answer. */
export interface ContractFixture {
  readonly file: string;
  readonly kind: "valid" | "invalid";
  readonly step: string;
  readonly expect: { readonly status: number; readonly code?: string; readonly field?: string };
}

export function contractFixtures(): readonly ContractFixture[] {
  return (JSON.parse(contractFile("b8/fixtures.json").toString("utf8")) as { fixtures: ContractFixture[] }).fixtures;
}
