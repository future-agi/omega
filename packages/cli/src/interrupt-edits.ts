/**
 * Parsing and local JSON Schema validation for `omega interrupts resolve --edit` and `--edits-file`.
 * Pure helpers with no `@omega/studio-protocol` import (CLI mirrors the Studio JSON Schema subset locally).
 */
import { validateAgainstSchema, type JsonObject } from "@omega/core";
import { ownField, regExpExec, regExpTest, setOwn, splitLiteral } from "./own-fields.js";
import { RemoteError, UsageError } from "./studio-read-remote.js";

export const MAX_INTERRUPT_EDITS = 100;
const EDIT_PAIR_PATTERN = /^([^=]+)=([\s\S]*)$/;
const FORBIDDEN_KEYS = new Set(["__proto__", "constructor", "prototype"]);
const JSON_REF_PREFIX = "#/";

function isRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function field(value: unknown, key: string): unknown {
  return isRecord(value) && Object.hasOwn(value, key) ? ownField(value, key) : undefined;
}

function nonEmptyText(value: unknown): value is string {
  return typeof value === "string" && value.length > 0;
}

/**
 * Gather repeatable `--edit <name>=<json>` options on `omega interrupts resolve` before `--`, keeping only the first
 * occurrence in `args` so the shared single-value option parser recognizes `--edit` while missing values still fail cleanly.
 */
export function gatherInterruptEdits(args: readonly string[]): { readonly args: string[]; readonly edits: string[] } {
  if (args[0] !== "resolve") return { args: [...args], edits: [] };
  const kept: string[] = [];
  const edits: string[] = [];
  for (let i = 0; i < args.length; i += 1) {
    const arg = args[i]!;
    if (arg === "--") {
      for (let j = i; j < args.length; j += 1) kept.push(args[j]!);
      break;
    }
    const value = args[i + 1];
    if (arg === "--edit" && value !== undefined && value.length > 0 && !value.startsWith("--")) {
      if (edits.length === 0) kept.push(arg, value);
      edits.push(value);
      i += 1;
      continue;
    }
    kept.push(arg);
  }
  return { args: kept, edits };
}

/** Parse one `--edit <name>=<json value>` entry strictly as JSON. */
export function parseInterruptEdit(raw: string): readonly [string, unknown] {
  const match = regExpExec(EDIT_PAIR_PATTERN, raw);
  if (match === null) {
    throw new UsageError(
      `Invalid --edit ${JSON.stringify(raw)}: use --edit <name>=<json value>, such as --edit amount=25 or --edit currency='"EUR"'.`
    );
  }
  const name = match[1]!;
  const rawValue = match[2]!;
  if (name.trim() === "" || FORBIDDEN_KEYS.has(name)) {
    throw new UsageError(
      `Invalid argument name ${JSON.stringify(name)} in --edit: provide a valid argument name, such as --edit amount=25.`
    );
  }
  if (rawValue.trim() === "") {
    throw new UsageError(
      `Invalid JSON for --edit ${name}: value is empty. Pass valid JSON, such as --edit ${name}=25 or --edit ${name}='"text"'.`
    );
  }
  try {
    return [name, JSON.parse(rawValue) as unknown];
  } catch {
    throw new UsageError(
      `Invalid JSON for --edit ${name}: could not parse value as JSON. Pass valid JSON, such as --edit ${name}=25 or --edit ${name}='"text"'.`
    );
  }
}

/** Parse repeated `--edit` flags, rejecting duplicate argument names and counts above {@link MAX_INTERRUPT_EDITS}. */
export function parseInterruptEdits(raws: readonly string[]): Array<readonly [string, unknown]> {
  const pairs = raws.map(parseInterruptEdit);
  const seen = new Set<string>();
  for (const [name] of pairs) {
    if (seen.has(name)) {
      throw new UsageError(`--edit names ${name} more than once. Pass each edited argument once.`);
    }
    seen.add(name);
  }
  if (pairs.length > MAX_INTERRUPT_EDITS) {
    throw new UsageError(`--edit changes at most ${MAX_INTERRUPT_EDITS} arguments.`);
  }
  return pairs;
}

/** Merge `--edits-file` object (if any) and parsed `--edit` entries into one patch object with own data properties. */
export function mergeEditPatch(fileValue: unknown, pairs: readonly (readonly [string, unknown])[]): Record<string, unknown> {
  const patch: Record<string, unknown> = Object.create(null) as Record<string, unknown>;
  if (fileValue !== undefined) {
    if (!isRecord(fileValue)) {
      throw new UsageError('--edits-file must hold a JSON object of argument names and values, such as {"amount": 25}.');
    }
    for (const key of Object.keys(fileValue)) {
      if (FORBIDDEN_KEYS.has(key)) {
        throw new UsageError(`Invalid argument name ${JSON.stringify(key)} in --edits-file.`);
      }
      setOwn(patch, key, ownField(fileValue, key));
    }
  }
  for (const [key, value] of pairs) setOwn(patch, key, value);
  const count = Object.keys(patch).length;
  if (count === 0) {
    throw new UsageError("An edit needs at least one argument: pass --edit <name>=<json value> or a non-empty JSON object in --edits-file.");
  }
  if (count > MAX_INTERRUPT_EDITS) {
    throw new UsageError(`An edit changes at most ${MAX_INTERRUPT_EDITS} arguments.`);
  }
  return patch;
}

/**
 * Validate edited arguments against the live interrupt fetched from `GET /studio/v1/interrupts/<id>`, and return
 * the full merged `edits` object that Studio sends (`{ ...originalInput, ...patch }`).
 */
export function validateAndMergeInterruptEdits(
  interruptId: string,
  item: unknown,
  patch: Readonly<Record<string, unknown>>
): Record<string, unknown> {
  const status = field(item, "status");
  if (status === "resolved") {
    const resolution = field(item, "resolution");
    const decision = field(resolution, "decision");
    const receiptId = field(resolution, "receiptId");
    const summary = nonEmptyText(decision) ? decision : "resolved";
    const receiptPart = nonEmptyText(receiptId) ? `, receipt ${receiptId}` : "";
    throw new RemoteError(
      `Interrupt ${interruptId} was already decided (${summary}${receiptPart}). Run \`omega interrupts get ${interruptId}\` to inspect the recorded decision.`
    );
  }
  if (status !== "pending") {
    throw new RemoteError(
      `Interrupt ${interruptId} has status ${String(status)} and cannot be decided. Run \`omega interrupts list\` to see open interrupts.`
    );
  }
  const kind = field(item, "kind");
  if (kind !== "tool" && kind !== "approval") {
    throw new RemoteError(
      `Interrupt ${interruptId} is a ${String(kind)}, not an approval, so it does not take --edit or --edits-file. Run \`omega interrupts get ${interruptId}\` to see the allowed decisions.`
    );
  }
  if (field(item, "remoteMcp") === true) {
    throw new RemoteError(
      `Interrupt ${interruptId} is a remote MCP tool call and does not take edited arguments. Run \`omega interrupts resolve ${interruptId} --approve\` or \`--reject --reason <text>\`.`
    );
  }
  const allowedDecisions = field(item, "allowedDecisions");
  if (Array.isArray(allowedDecisions) && !allowedDecisions.includes("edit")) {
    const allowedText = allowedDecisions.length > 0 ? allowedDecisions.map(String).join(", ") : "none";
    throw new RemoteError(
      `Interrupt ${interruptId} does not allow editing arguments (allowed: ${allowedText}). Run \`omega interrupts get ${interruptId}\` to inspect the allowed decisions.`
    );
  }
  const decisions = field(item, "decisions");
  if (Array.isArray(decisions) && decisions.length > 0 && !decisions.includes("edit") && !decisions.includes("approve")) {
    throw new RemoteError(
      `Interrupt ${interruptId} does not allow approve with edits (decisions: ${decisions.map(String).join(", ")}). Run \`omega interrupts get ${interruptId}\` to inspect the allowed decisions.`
    );
  }

  const schema = kind === "tool" ? field(field(item, "tool"), "inputSchema") : field(item, "inputSchema");
  if (!isRecord(schema)) {
    throw new RemoteError(
      `Interrupt ${interruptId} exposes no argument schema, so its arguments cannot be edited. Run \`omega interrupts get ${interruptId}\` to inspect it, or approve without --edit.`
    );
  }

  const targetName = kind === "tool"
    ? (nonEmptyText(field(field(item, "tool"), "toolName")) ? String(field(field(item, "tool"), "toolName")) : String(field(item, "label") ?? "tool"))
    : String(field(item, "label") ?? field(item, "nodeId") ?? "approval");

  // Reject unknown edited argument names when the schema declares properties and does not explicitly allow arbitrary extras.
  const properties = field(schema, "properties");
  const additional = field(schema, "additionalProperties");
  if (isRecord(properties) && additional !== true && !isRecord(additional)) {
    const knownKeys = Object.keys(properties);
    for (const key of Object.keys(patch)) {
      if (!Object.hasOwn(properties, key)) {
        const knownText = knownKeys.length > 0 ? knownKeys.join(", ") : "(none)";
        throw new UsageError(
          `Unknown argument ${JSON.stringify(key)} for ${targetName}. Known arguments: ${knownText}. Run \`omega interrupts get ${interruptId}\` to inspect the current arguments.`
        );
      }
    }
  }

  // Merge edited keys onto the original input object (exact object Studio sends).
  const merged: Record<string, unknown> = {};
  const rawInput = field(item, "input");
  if (isRecord(rawInput)) {
    for (const key of Object.keys(rawInput)) {
      setOwn(merged, key, ownField(rawInput, key));
    }
  }
  for (const key of Object.keys(patch)) {
    setOwn(merged, key, ownField(patch, key));
  }

  // An MCP server checks its own patterns; core's check knows to leave them out.
  const violations = field(schema, "x-omega-patterns") === "server"
    ? validateAgainstSchema(merged, schema as JsonObject).errors.map(({ path, message }) => ({ path: dollarPath(path), message }))
    : validateJsonSchema(schema, merged, schema);
  if (violations.length > 0) {
    const first = violations[0]!;
    throw new UsageError(
      `Edited arguments do not fit ${targetName}'s schema: ${first.path} ${first.message}. Fix the --edit value or --edits-file and retry, or run \`omega interrupts get ${interruptId}\` to inspect the current arguments.`
    );
  }
  return merged;
}

interface Violation { readonly path: string; readonly message: string }

/** Core's `/items/0/name` as this file writes it: `$.items[0].name`. */
function dollarPath(pointer: string): string {
  const parts = splitLiteral(pointer, "/").slice(1);
  return `$${parts.map((part) => (regExpTest(/^\d+$/, part) ? `[${part}]` : `.${part}`)).join("")}`;
}

function canonicalKey(value: unknown): string {
  if (value === null || typeof value !== "object") return typeof value === "string" ? JSON.stringify(value) : String(value);
  if (Array.isArray(value)) return `[${value.map(canonicalKey).join(",")}]`;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record).sort();
  return `{${keys.map((k) => `${JSON.stringify(k)}:${canonicalKey(ownField(record, k))}`).join(",")}}`;
}

function resolveRef(ref: string, root: Record<string, unknown>): Record<string, unknown> | undefined {
  if (!ref.startsWith(JSON_REF_PREFIX)) return undefined;
  const parts = splitLiteral(ref, "/");
  let current: unknown = root;
  for (let i = 1; i < parts.length; i += 1) {
    const segment = parts[i]!.replaceAll("~1", "/").replaceAll("~0", "~");
    if (!isRecord(current) || !Object.hasOwn(current, segment)) return undefined;
    current = ownField(current, segment);
  }
  return isRecord(current) ? current : undefined;
}

function matchesType(value: unknown, expected: string): boolean {
  switch (expected) {
    case "null": return value === null;
    case "boolean": return typeof value === "boolean";
    case "string": return typeof value === "string";
    case "number": return typeof value === "number" && Number.isFinite(value);
    case "integer": return typeof value === "number" && Number.isInteger(value);
    case "array": return Array.isArray(value);
    case "object": return isRecord(value);
    default: return true;
  }
}

function validateJsonSchema(
  schema: Record<string, unknown>,
  value: unknown,
  root: Record<string, unknown>,
  path = "$",
  depth = 0
): Violation[] {
  if (depth > 32) return [];
  const ref = field(schema, "$ref");
  if (typeof ref === "string") {
    const target = resolveRef(ref, root);
    return target === undefined ? [] : validateJsonSchema(target, value, root, path, depth + 1);
  }

  const out: Violation[] = [];
  const typeSpec = field(schema, "type");
  if (typeof typeSpec === "string") {
    if (!matchesType(value, typeSpec)) {
      out.push({ path, message: `must be ${typeSpec}` });
      return out;
    }
  } else if (Array.isArray(typeSpec)) {
    const allowed = typeSpec.filter((t): t is string => typeof t === "string");
    if (allowed.length > 0 && !allowed.some((t) => matchesType(value, t))) {
      out.push({ path, message: `must be one of ${allowed.join(", ")}` });
      return out;
    }
  }

  if (Object.hasOwn(schema, "const")) {
    const expected = ownField(schema, "const");
    if (canonicalKey(value) !== canonicalKey(expected)) {
      out.push({ path, message: `must equal ${JSON.stringify(expected)}` });
    }
  }

  const enumSpec = field(schema, "enum");
  if (Array.isArray(enumSpec)) {
    const targetKey = canonicalKey(value);
    if (!enumSpec.some((entry) => canonicalKey(entry) === targetKey)) {
      out.push({ path, message: `must be one of ${enumSpec.map((e) => JSON.stringify(e)).join(", ")}` });
    }
  }

  if (typeof value === "number" && Number.isFinite(value)) {
    const min = field(schema, "minimum");
    if (typeof min === "number" && value < min) out.push({ path, message: `must be >= ${min}` });
    const max = field(schema, "maximum");
    if (typeof max === "number" && value > max) out.push({ path, message: `must be <= ${max}` });
    const exMin = field(schema, "exclusiveMinimum");
    if (typeof exMin === "number" && value <= exMin) out.push({ path, message: `must be > ${exMin}` });
    const exMax = field(schema, "exclusiveMaximum");
    if (typeof exMax === "number" && value >= exMax) out.push({ path, message: `must be < ${exMax}` });
    const mult = field(schema, "multipleOf");
    if (typeof mult === "number" && mult > 0) {
      const ratio = value / mult;
      if (Math.abs(ratio - Math.round(ratio)) > 1e-9) out.push({ path, message: `must be a multiple of ${mult}` });
    }
  }

  if (typeof value === "string") {
    const chars = Array.from(value).length;
    const minLen = field(schema, "minLength");
    if (typeof minLen === "number" && chars < minLen) out.push({ path, message: `must have length >= ${minLen}` });
    const maxLen = field(schema, "maxLength");
    if (typeof maxLen === "number" && chars > maxLen) out.push({ path, message: `must have length <= ${maxLen}` });
    const pattern = field(schema, "pattern");
    if (typeof pattern === "string") {
      try {
        if (!regExpTest(new RegExp(pattern, "u"), value)) out.push({ path, message: `must match pattern ${pattern}` });
      } catch {
        // Defer unsupported regex patterns to the server.
      }
    }
  }

  if (Array.isArray(value)) {
    const minItems = field(schema, "minItems");
    if (typeof minItems === "number" && value.length < minItems) out.push({ path, message: `must contain at least ${minItems} items` });
    const maxItems = field(schema, "maxItems");
    if (typeof maxItems === "number" && value.length > maxItems) out.push({ path, message: `must contain at most ${maxItems} items` });
    if (field(schema, "uniqueItems") === true) {
      const seen = new Set<string>();
      for (const item of value) {
        const key = canonicalKey(item);
        if (seen.has(key)) { out.push({ path, message: "must not contain duplicate items" }); break; }
        seen.add(key);
      }
    }
    const prefixItems = field(schema, "prefixItems");
    let startIndex = 0;
    if (Array.isArray(prefixItems)) {
      startIndex = prefixItems.length;
      for (let i = 0; i < Math.min(prefixItems.length, value.length); i += 1) {
        const sub = prefixItems[i];
        if (isRecord(sub)) out.push(...validateJsonSchema(sub, value[i], root, `${path}[${i}]`, depth + 1));
      }
    }
    const items = field(schema, "items");
    if (items === false && value.length > startIndex) {
      out.push({ path: `${path}[${startIndex}]`, message: "is not allowed" });
    } else if (isRecord(items)) {
      for (let i = startIndex; i < value.length; i += 1) {
        out.push(...validateJsonSchema(items, value[i], root, `${path}[${i}]`, depth + 1));
      }
    }
  }

  if (isRecord(value)) {
    const keys = Object.keys(value);
    const minProps = field(schema, "minProperties");
    if (typeof minProps === "number" && keys.length < minProps) out.push({ path, message: `must have at least ${minProps} properties` });
    const maxProps = field(schema, "maxProperties");
    if (typeof maxProps === "number" && keys.length > maxProps) out.push({ path, message: `must have at most ${maxProps} properties` });
    const required = field(schema, "required");
    if (Array.isArray(required)) {
      for (const reqKey of required) {
        if (typeof reqKey === "string" && !Object.hasOwn(value, reqKey)) {
          out.push({ path: `${path}.${reqKey}`, message: "is required" });
        }
      }
    }
    const properties = field(schema, "properties");
    const additional = field(schema, "additionalProperties");
    for (const key of keys) {
      const childPath = `${path}.${key}`;
      const childValue = ownField(value, key);
      if (isRecord(properties) && Object.hasOwn(properties, key)) {
        const propSchema = ownField(properties, key);
        if (isRecord(propSchema)) out.push(...validateJsonSchema(propSchema, childValue, root, childPath, depth + 1));
      } else if (additional === false) {
        out.push({ path: childPath, message: "is not an allowed argument" });
      } else if (isRecord(additional)) {
        out.push(...validateJsonSchema(additional, childValue, root, childPath, depth + 1));
      }
    }
  }

  const allOf = field(schema, "allOf");
  if (Array.isArray(allOf)) {
    for (const branch of allOf) {
      if (isRecord(branch)) out.push(...validateJsonSchema(branch, value, root, path, depth + 1));
    }
  }
  const anyOf = field(schema, "anyOf");
  if (Array.isArray(anyOf)) {
    const branches = anyOf.filter(isRecord);
    if (branches.length > 0 && !branches.some((branch) => validateJsonSchema(branch, value, root, path, depth + 1).length === 0)) {
      out.push({ path, message: "does not match any allowed schema" });
    }
  }
  const oneOf = field(schema, "oneOf");
  if (Array.isArray(oneOf)) {
    const branches = oneOf.filter(isRecord);
    const matches = branches.filter((branch) => validateJsonSchema(branch, value, root, path, depth + 1).length === 0).length;
    if (branches.length > 0 && matches !== 1) {
      out.push({ path, message: matches === 0 ? "does not match any allowed schema" : "matches more than one exclusive schema" });
    }
  }
  const notSchema = field(schema, "not");
  if (isRecord(notSchema) && validateJsonSchema(notSchema, value, root, path, depth + 1).length === 0) {
    out.push({ path, message: "matches a disallowed schema" });
  }
  return out;
}
