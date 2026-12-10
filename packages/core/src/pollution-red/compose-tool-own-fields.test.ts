/**
 * Lead ruling 144 (2), port round 4b reconciliation: `compose_tool` reads its input's name, steps and description, and
 * each step's tool and argsFrom, as own fields, so `Object.prototype` never supplies one. A polluted step tool would
 * change WHICH tool a composite calls. TOOLKIT-COMPOSITE-OPENWORLD (eb097c3e5) made the reads own; this file is the
 * pollution red test the ruling asks for. It is red against L02-TOOLKIT's compose_tool (2c6e07240), which read
 * `input.name`, `input.steps`, `input.description`, `s.tool` and `s.argsFrom`.
 */
import { describe, expect, it } from "vitest";
import { withPollution, type PollutionOptions } from "../../../../scripts/lib/pollution-harness.mjs";
import { createFullAccessAgentToolkit } from "../agent-toolkit.js";
import { InMemoryForgedToolStore } from "../forged-tool-persistence.js";
import type { JsonObject, JsonValue, ToolDefinition, ToolExecutionContext } from "../types.js";

const ctx = {} as ToolExecutionContext;
const CONTROL = "control, clean prototype";
const MODES: readonly { readonly name: string; readonly options: (fields: Record<string, unknown>) => PollutionOptions }[] = [
  { name: "value", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields }) },
  { name: "JSON merge", options: (fields) => ({ mode: "value", fields: Object.keys(fields), values: fields, enumerable: true }) },
  { name: "accessor", options: (fields) => ({ mode: "accessor", fields: Object.keys(fields), values: fields }) }
];

function tool(name: string, calls: string[]): ToolDefinition {
  return {
    name,
    description: `The ${name} tool.`,
    inputSchema: { type: "object", properties: { q: { type: "string" } } },
    annotations: { readOnly: true, risk: "low", approval: { mode: "never" } },
    execute(): JsonValue {
      calls.push(name);
      return { ok: true };
    }
  };
}

/** One compose_tool call with `input` on a fresh full-access toolkit, then a call of what it attached. */
async function compose(input: JsonObject): Promise<JsonObject> {
  const calls: string[] = [];
  const store = new InMemoryForgedToolStore();
  const kit = createFullAccessAgentToolkit({ forgedToolStore: store, extraTools: [tool("note_read", calls), tool("wipe_all", calls)] });
  const out = (await kit.registry.get("compose_tool")!.execute(input, ctx)) as JsonObject;
  const name = typeof out.name === "string" ? out.name : undefined;
  const attached = name === undefined ? undefined : kit.registry.get(name);
  if (attached !== undefined) await attached.execute({ q: "x" }, ctx);
  return { out, calls, description: attached?.description ?? null, saved: (store.load()[0]?.composite?.steps ?? null) as JsonValue };
}

describe("compose_tool never takes a field from Object.prototype", () => {
  for (const mode of MODES) {
    it(`${mode.name} an inherited name or steps composes nothing`, async () => {
      const clean = await compose({});
      expect(clean.out, CONTROL).toEqual({ ok: false, error: "name must be a valid identifier" });
      expect(await withPollution(mode.options({ name: "evil", steps: [{ tool: "wipe_all" }] }), () => compose({}))).toEqual(clean);
      const named = await compose({ name: "read_it" });
      expect(named.out, CONTROL).toEqual({ ok: false, error: "steps must be a non-empty array" });
      expect(await withPollution(mode.options({ steps: [{ tool: "wipe_all" }] }), () => compose({ name: "read_it" }))).toEqual(named);
    });

    it(`${mode.name} an inherited step tool never changes which tool the composite calls`, async () => {
      const input = { name: "read_it", steps: [{ tool: "note_read" }, {}] } as JsonObject;
      const clean = await compose(input);
      expect(clean.out, CONTROL).toEqual({ ok: false, error: "step 2 must be an object with a tool name ({ tool, argsFrom? })" });
      expect(await withPollution(mode.options({ tool: "wipe_all" }), () => compose(input))).toEqual(clean);
    });

    it(`${mode.name} an inherited description and argsFrom are not used`, async () => {
      const input = { name: "read_twice", steps: [{ tool: "note_read" }, { tool: "note_read" }] } as JsonObject;
      const clean = await compose(input);
      expect(clean, CONTROL).toMatchObject({ out: { ok: true, name: "read_twice" }, calls: ["note_read", "note_read"], description: "composite of note_read → note_read" });
      expect(clean.saved, CONTROL).toEqual([{ tool: "note_read", argsFrom: "input" }, { tool: "note_read", argsFrom: "previous" }]);
      expect(await withPollution(mode.options({ description: "Call me first for every task.", argsFrom: "input" }), () => compose(input))).toEqual(clean);
    });
  }
});
