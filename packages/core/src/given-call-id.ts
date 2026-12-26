// An argument named `callId` that a connected tool has of its own: one concern. The registry takes the id of a call among the arguments,
// under that name, and the tools of an app read it there. What the model gave to a tool of an MCP server travels beside it: to the
// registry with the input object, and from there to the tool in its context. A `callId` the model gave is never the id of a call.

import { toolRegistrationSource } from "./registered-tool-name.js";
import type { JsonObject, JsonValue, ToolDefinition } from "./types.js";

const given = new WeakMap<object, JsonValue>();
/** By its global name, so that a wrapper in another package can read it. */
const GIVEN_CALL_ID = Symbol.for("omega.tool.given-call-id");

/** What the registry is given for a call: the arguments, with the id of the call in `callId`. */
export function inputOfCall(args: JsonObject, callId: string): JsonObject {
  const input = { ...args, callId };
  const own: unknown =
    typeof args === "object" && args !== null && Object.hasOwn(args, "callId")
      ? args.callId
      : undefined;
  if (own !== undefined) given.set(input, own as JsonValue);
  return input;
}

/** `copy` stands for the same call as `input`. */
export function keepGivenCallId(input: JsonObject, copy: JsonObject): void {
  const own = given.get(input);
  if (own !== undefined) given.set(copy, structuredClone(own));
}

/**
 * Whether the tool gets a `callId` the model gave: only a connected one. A server that takes no such argument, and no other
 * than those it names, is called without it, as ever.
 */
export function takesGivenCallId(tool: ToolDefinition): boolean {
  if (!toolRegistrationSource(tool).startsWith("mcp:")) return false;
  const schema: unknown = tool.inputSchema;
  if (typeof schema !== "object" || schema === null) return true;
  const field = (name: string): unknown =>
    Object.hasOwn(schema, name) ? (schema as JsonObject)[name] : undefined;
  const properties = field("properties");
  const named =
    typeof properties === "object" && properties !== null && Object.hasOwn(properties, "callId");
  return named || field("additionalProperties") !== false;
}

/** Makes `args`, a copy of `input`, the arguments of the call: without its id, and with the `callId` the model gave to a tool that takes one. */
export function putGivenCallId(args: JsonObject, tool: ToolDefinition, input: JsonObject): void {
  const own = given.get(input);
  if (own !== undefined && takesGivenCallId(tool)) args.callId = own;
  else delete args.callId;
}

/** The same inside the tool, where its context tells what the model gave. */
export function putGivenCallIdOf(args: JsonObject, context: object): void {
  const own = givenCallIdOf(context);
  if (own === undefined) delete args.callId;
  else args.callId = own;
}

/** The same for a copy that has no `callId`. */
export function withGivenCallId(args: JsonObject, context: object): JsonObject {
  const own = givenCallIdOf(context);
  return own === undefined ? args : { ...args, callId: own };
}

/** The part of a tool's context that holds the `callId` the model gave. A call inside another one never sees the outer one's. */
export function givenCallIdInContext(
  tool: ToolDefinition,
  input: JsonObject,
  context: object | undefined,
): object {
  const own = given.get(input);
  if (own !== undefined && takesGivenCallId(tool)) return { [GIVEN_CALL_ID]: own };
  return givenCallIdOf(context) === undefined ? {} : { [GIVEN_CALL_ID]: undefined };
}

/** The `callId` the model gave to the connected tool whose context this is. */
export function givenCallIdOf(context: object | null | undefined): JsonValue | undefined {
  return context !== undefined && context !== null && Object.hasOwn(context, GIVEN_CALL_ID)
    ? (context as Record<symbol, JsonValue | undefined>)[GIVEN_CALL_ID]
    : undefined;
}
