import type { JsonObject, JsonValue, ToolDefinition } from "@omega/core";
import { copyTool } from "./tool-copy.js";

const schemaMaps = new Set(["properties", "patternProperties", "$defs", "definitions", "dependentSchemas", "dependencies"]);
const schemaLists = new Set(["allOf", "anyOf", "oneOf", "prefixItems"]);
const schemaChildren = new Set([
  "items", "additionalItems", "additionalProperties", "unevaluatedItems", "unevaluatedProperties",
  "contains", "propertyNames", "not", "if", "then", "else", "contentSchema"
]);

function shortDescription(description: string, maxChars: number): string {
  const text = description.trim();
  const sentence = text.match(/^[\s\S]*?[.!?](?=\s|$)/u)?.[0] ?? text;
  if (sentence.length <= maxChars) return sentence;
  const head = sentence.slice(0, maxChars);
  const lastSpace = head.lastIndexOf(" ");
  return (lastSpace > 0 ? head.slice(0, lastSpace) : head).trimEnd();
}

function isObject(value: JsonValue): value is JsonObject {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function compactChild(value: JsonValue): JsonValue {
  return isObject(value) ? compactSchema(value) : value;
}

function compactSchema(schema: JsonObject): JsonObject {
  const entries: [string, JsonValue][] = [];
  for (const [key, value] of Object.entries(schema)) {
    if (key === "examples") continue;
    let compact = value;
    if (key === "description" && typeof value === "string") {
      compact = shortDescription(value, 120);
    } else if (schemaMaps.has(key) && isObject(value)) {
      compact = Object.fromEntries(Object.entries(value).map(([name, child]) => [name, compactChild(child)]));
    } else if ((schemaLists.has(key) || key === "items") && Array.isArray(value)) {
      compact = value.map(compactChild);
    } else if (schemaChildren.has(key)) {
      compact = compactChild(value);
    }
    // Recurse only through schema keywords: names in `properties` and data in default/enum/const
    // may themselves be called `description` or `examples` and must remain intact.
    entries.push([key, compact]);
  }
  return Object.fromEntries(entries);
}

/** Pure opt-in projection: shorten documentation, retaining tool behavior and schema constraints. */
export function compactToolDefinitions(tools: readonly ToolDefinition[]): ToolDefinition[] {
  return tools.map((tool) => copyTool(tool, {
    description: shortDescription(tool.description, 240),
    inputSchema: compactSchema(tool.inputSchema)
  }));
}
