import { describe, expect, it } from "vitest";
import { studioOpenApiDocument } from "./conformance/openapi.js";
import { parseStudioForkRequest, parseStudioThreadStateUpdate } from "./fork.js";
import { parseStudioInterruptResolveRequest } from "./interrupt.js";
import { parseStudioContinueRequest, parseStudioRunCommandRequest } from "./run.js";

type Outcome = { readonly value: Record<string, unknown> } | { readonly status: number; readonly message: string; readonly field: unknown };

function attempt(parse: (value: unknown) => unknown, input: unknown): Outcome {
  try {
    return { value: (parse(input) ?? {}) as Record<string, unknown> };
  } catch (error) {
    const caught = error as { status?: number; message?: string; details?: { field?: unknown } };
    return { status: caught.status ?? 0, message: String(caught.message), field: caught.details?.field };
  }
}

const cases: ReadonlyArray<{
  readonly name: string;
  readonly parse: (value: unknown) => unknown;
  readonly base: Record<string, unknown>;
  readonly fields: readonly string[];
  readonly prefix: string;
  readonly schema: string;
}> = [
  { name: "fork", parse: parseStudioForkRequest, base: { checkpointId: "cp-1" }, fields: ["allowGraphChange", "allowUnfingerprintedCheckpoint"], prefix: "fork request", schema: "StudioForkRequest" },
  { name: "state update", parse: parseStudioThreadStateUpdate, base: { values: { count: 1 } }, fields: ["allowGraphChange", "allowUnfingerprintedCheckpoint"], prefix: "state update", schema: "StudioThreadStateUpdate" },
  { name: "continue", parse: parseStudioContinueRequest, base: { checkpointId: "cp-1" }, fields: ["allowUnfingerprintedCheckpoint"], prefix: "continue request", schema: "StudioContinueRequest" },
  { name: "run command", parse: parseStudioRunCommandRequest, base: { command: { resume: "yes" } }, fields: ["allowUnfingerprintedCheckpoint"], prefix: "", schema: "StudioRunCommandRequest" },
  { name: "resolve", parse: parseStudioInterruptResolveRequest, base: { decision: "approve" }, fields: ["allowUnfingerprintedCheckpoint"], prefix: "resolve request", schema: "StudioInterruptResolveRequest" }
];

describe("resume switch fields", () => {
  it("the fork, state update, continue, run command and resolve parsers keep the switches, refuse other values with the fixed message, and the OpenAPI document declares them", () => {
    const schemas = (studioOpenApiDocument() as { components: { schemas: Record<string, { properties?: Record<string, { type?: unknown }> }> } }).components.schemas;
    const failures: string[] = [];
    for (const item of cases) {
      for (const field of item.fields) {
        for (const flag of [true, false]) {
          const outcome = attempt(item.parse, { ...item.base, [field]: flag });
          if (!("value" in outcome) || outcome.value[field] !== flag) failures.push(`${item.name} ${field}=${flag} not kept: ${JSON.stringify(outcome)}`);
        }
        for (const bad of ["true", 1, null, "yes", {}]) {
          const outcome = attempt(item.parse, { ...item.base, [field]: bad });
          const expected = `${item.prefix} ${field} must be true or false`.trim();
          const fits = "status" in outcome && outcome.status === 400 && outcome.field === field
            && (item.prefix === "" ? outcome.message.includes(`${field} must be true or false`) : outcome.message === expected);
          if (!fits) failures.push(`${item.name} ${field}=${JSON.stringify(bad)} wrong refusal: ${JSON.stringify(outcome)}`);
        }
        if (schemas[item.schema]?.properties?.[field]?.type !== "boolean") failures.push(`${item.schema} schema does not declare ${field} as boolean`);
      }
    }
    expect(failures).toEqual([]);
  });
});
