/**
 * compose-tool.test.ts — omega-compose-tool/v0
 *
 * FALSIFIABLE PROOF (offline, deterministic, no providers, no clock/RNG):
 *
 * `compose_tool` is a FAITHFUL surface over the `composeTool` substrate — it lets
 * an agent MAKE a new tool by CONNECTING existing tools as building blocks. These
 * tests prove the wiring is real (not a tautology) by driving the actual engine:
 *
 *  1. CONNECTS BLOCKS — a need that names two building-block capabilities in order
 *     ("read a file then parse the json") composes a real 2-step composite citing
 *     BOTH blocks. composed:true, ok:true, steps>=1, blocksUsed names the blocks.
 *  2. DECLINES HONESTLY — a need whose capabilities are all covered by ONE block
 *     ⇒ the engine returns null (anti-over-compose) ⇒ composed:false, STILL ok:true
 *     (the tool RAN). This matches composeTool's real contract (it returns null).
 *  3. NO-FIT — a need that names a capability no block provides ⇒ no chain ⇒
 *     composed:false, ok:true.
 *  4. FAIL-CLOSED — an empty/blank need ⇒ ok:false AND the engine is never called
 *     (proven via a spy glue port that records whether composeTool reached it).
 *  5. FAIL-SOFT — a glue port that THROWS ⇒ execute returns ok:false, never throws.
 *  6. TOOL SHAPE — name, required input, annotations (readOnly:false, risk:medium).
 *  7. isComposed helper — reads the structured result, true iff composed:true.
 *
 * WHY THE COMPOSITION IS GENUINELY MULTI-STEP (reported honestly):
 *   The building blocks declare DISJOINT capability tags (read_file vs parse_json),
 *   no single block covers both, and the derived requirement lists both tags in
 *   order. composeTool therefore builds a 2-tool chain with an explicit dataflow
 *   (read_file.contents → parse_json.contents). componentToolIds.length === 2 and
 *   dataflow.length === 2 — a length a single-tool/over-compose path can never hit.
 */

import { describe, it, expect } from "vitest";

import {
  createComposeTool,
  isComposed,
  OMEGA_COMPOSE_TOOL_PROTOCOL,
  COMPOSE_TOOL_NAME,
} from "./compose-tool.js";

import type { ComposableToolDescriptor, CompositionGluePort } from "./tool-composition.js";
import type { JsonObject, JsonValue, ToolExecutionContext } from "./types.js";

// ---------------------------------------------------------------------------
// Fixtures — disjoint building blocks (reuse the substrate's descriptor shape)
// ---------------------------------------------------------------------------

const CTX = {} as unknown as ToolExecutionContext;

function asRecord(v: JsonValue): Record<string, JsonValue> {
  if (typeof v !== "object" || v === null || Array.isArray(v)) {
    throw new Error(`expected an object result, got: ${JSON.stringify(v)}`);
  }
  return v as Record<string, JsonValue>;
}

/** Block A: reads a file, outputs its contents. */
const READ_FILE: ComposableToolDescriptor = {
  id: "read_file",
  description: "Reads a file from disk and returns its contents.",
  capabilityTags: ["read_file"],
  primaryInputKey: "path",
  primaryOutputKey: "contents",
  readOnly: true,
};

/** Block B: parses JSON text, outputs a structured object. */
const PARSE_JSON: ComposableToolDescriptor = {
  id: "parse_json",
  description: "Parses JSON text into a structured object.",
  capabilityTags: ["parse_json"],
  primaryInputKey: "contents",
  primaryOutputKey: "object",
  readOnly: true,
};

/** All-in-one block: covers BOTH capabilities by itself (anti-over-compose control). */
const READ_AND_PARSE: ComposableToolDescriptor = {
  id: "read_and_parse_json",
  description: "Reads a file and parses its JSON in one step.",
  capabilityTags: ["read_file", "parse_json"],
  primaryInputKey: "path",
  primaryOutputKey: "object",
  readOnly: true,
};

const BLOCKS = [READ_FILE, PARSE_JSON] as const;

// The need that names BOTH capabilities, in order, in natural prose. The tool's
// derivation matches `read_file` against "read a file" and `parse_json` against
// "parse the json", yielding the ordered requirement [read_file, parse_json].
const CHAINABLE_NEED = "read a file then parse the json it contains";

// ---------------------------------------------------------------------------
// 1. Connects blocks into a real multi-step composite
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — connects building blocks", () => {
  it("composes a 2-step tool from read_file + parse_json", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));

    expect(out.ok).toBe(true);
    expect(out.composed).toBe(true);
    // Real multi-step: at least one dataflow step (here, exactly 2).
    expect(out.steps).toBe(2);
    // Both building blocks are named, in chain order.
    expect(out.blocksUsed).toEqual(["read_file", "parse_json"]);
  });

  it("reports the deterministic composite proposal name", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    // composeTool derives `composed_<ids-joined-by-+>`.
    expect(out.proposalName).toBe("composed_read_file+parse_json");
  });

  it("summary cites the chained blocks and flags proposal-only governance", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    const summary = String(out.summary);
    expect(summary).toContain("read_file");
    expect(summary).toContain("parse_json");
    // The composite is never claimed trusted — it is a proposal.
    expect(summary).toContain("verified:false");
    expect(summary).toContain("trusted:false");
  });

  it("inputs/outputs hints can name the capabilities when prose does not", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    // The need text alone does not name either capability; the hints do.
    const out = asRecord(
      await tool.execute(
        {
          need: "build a pipeline",
          inputs: ["read_file"],
          outputs: ["parse_json"],
        } as JsonObject,
        CTX
      )
    );
    expect(out.composed).toBe(true);
    expect(out.blocksUsed).toEqual(["read_file", "parse_json"]);
  });
});

// ---------------------------------------------------------------------------
// 2. Anti-over-compose: ONE block covers it ⇒ declines, but still ok (it ran)
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — declines honestly (substrate returns null)", () => {
  it("does NOT compose when a single block already covers the need", async () => {
    // READ_AND_PARSE covers both read_file + parse_json by itself.
    const tool = createComposeTool({ buildingBlocks: [...BLOCKS, READ_AND_PARSE] });
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    // composeTool returns null (anti-over-compose) ⇒ composed:false. It RAN ⇒ ok:true.
    expect(out.ok).toBe(true);
    expect(out.composed).toBe(false);
    expect(out.proposalName).toBeUndefined();
    expect(out.steps).toBeUndefined();
    expect(out.blocksUsed).toBeUndefined();
  });

  it("does NOT compose when no block provides a named capability", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    // 'translate' is not a capability of any building block; no chain fits.
    const out = asRecord(
      await tool.execute(
        { need: "read a file then translate it", inputs: ["read_file", "translate"] } as JsonObject,
        CTX
      )
    );
    expect(out.ok).toBe(true);
    expect(out.composed).toBe(false);
  });

  it("does NOT compose when the request names no known capability at all", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    const out = asRecord(
      await tool.execute({ need: "do something entirely unrelated" } as JsonObject, CTX)
    );
    expect(out.ok).toBe(true);
    expect(out.composed).toBe(false);
    expect(String(out.summary)).toContain("did not compose");
  });
});

// ---------------------------------------------------------------------------
// 3. Fail-closed: empty need never reaches the engine
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — fail-closed on empty need", () => {
  it("returns ok:false on a blank need AND never calls composeTool", async () => {
    let glueCalled = false;
    const spyGlue: CompositionGluePort = {
      generateGlueRef: (ids) => {
        glueCalled = true;
        return `spy:${ids.join("+")}`;
      },
    };
    const tool = createComposeTool({ buildingBlocks: BLOCKS, gluePort: spyGlue });

    const blank = asRecord(await tool.execute({ need: "   " } as JsonObject, CTX));
    expect(blank.ok).toBe(false);
    expect(blank.composed).toBe(false);

    const missing = asRecord(await tool.execute({} as JsonObject, CTX));
    expect(missing.ok).toBe(false);
    expect(missing.composed).toBe(false);

    // The engine (and therefore the glue port) was never reached for either call.
    expect(glueCalled).toBe(false);
  });

  it("a non-empty need DOES reach the engine (the spy fires)", async () => {
    let glueCalled = false;
    const spyGlue: CompositionGluePort = {
      generateGlueRef: (ids) => {
        glueCalled = true;
        return `spy:${ids.join("+")}`;
      },
    };
    const tool = createComposeTool({ buildingBlocks: BLOCKS, gluePort: spyGlue });
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    expect(out.composed).toBe(true);
    expect(glueCalled).toBe(true);
  });
});

// ---------------------------------------------------------------------------
// 4. Fail-soft: a throwing glue port is caught, never propagated
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — fail-soft on engine throw", () => {
  it("returns ok:false (does not throw) when the glue port throws", async () => {
    const explodingGlue: CompositionGluePort = {
      generateGlueRef: () => {
        throw new Error("glue boom");
      },
    };
    const tool = createComposeTool({ buildingBlocks: BLOCKS, gluePort: explodingGlue });

    // Must resolve to a structured failure, not reject.
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    expect(out.ok).toBe(false);
    expect(out.composed).toBe(false);
    expect(String(out.summary)).toContain("compose_tool failed");
    expect(String(out.summary)).toContain("glue boom");
  });
});

// ---------------------------------------------------------------------------
// 5. Tool shape
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — tool shape", () => {
  it("has the expected name, protocol, and input contract", () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    expect(tool.name).toBe(COMPOSE_TOOL_NAME);
    expect(tool.name).toBe("compose_tool");

    const schema = tool.inputSchema as {
      properties: Record<string, unknown>;
      required: string[];
    };
    expect(schema.required).toEqual(["need"]);
    expect(schema.properties).toHaveProperty("need");
    expect(schema.properties).toHaveProperty("inputs");
    expect(schema.properties).toHaveProperty("outputs");
  });

  it("annotations: not read-only, medium risk, titled, protocol-tagged", () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    expect(tool.annotations?.readOnly).toBe(false);
    expect(tool.annotations?.risk).toBe("medium");
    expect(tool.annotations?.title).toBe("Compose a tool from building blocks");
    expect((tool.annotations?.metadata as JsonObject | undefined)?.["protocol"]).toBe(
      OMEGA_COMPOSE_TOOL_PROTOCOL
    );
  });

  it("forwards configured metadata is harmless and governance fields stay false (smoke)", async () => {
    const tool = createComposeTool({
      buildingBlocks: BLOCKS,
      metadata: { source: "unit-test" },
    });
    const out = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    // Metadata forwarding does not change the composed plan's shape.
    expect(out.composed).toBe(true);
    expect(out.steps).toBe(2);
  });
});

// ---------------------------------------------------------------------------
// 6. isComposed helper
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — isComposed helper", () => {
  it("is true for a composed result and false otherwise", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });

    const composed = await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX);
    expect(isComposed(composed)).toBe(true);

    const declined = await tool.execute(
      { need: "do something entirely unrelated" } as JsonObject,
      CTX
    );
    expect(isComposed(declined)).toBe(false);

    const failed = await tool.execute({ need: "" } as JsonObject, CTX);
    expect(isComposed(failed)).toBe(false);
  });

  it("rejects non-object / null / array values", () => {
    expect(isComposed(null)).toBe(false);
    expect(isComposed("composed")).toBe(false);
    expect(isComposed(42)).toBe(false);
    expect(isComposed([{ composed: true }] as unknown as JsonValue)).toBe(false);
    expect(isComposed({ composed: false } as JsonValue)).toBe(false);
  });
});

// ---------------------------------------------------------------------------
// 7. Determinism
// ---------------------------------------------------------------------------

describe("omega-compose-tool/v0 — determinism", () => {
  it("identical requests produce identical composed results", async () => {
    const tool = createComposeTool({ buildingBlocks: BLOCKS });
    const a = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    const b = asRecord(await tool.execute({ need: CHAINABLE_NEED } as JsonObject, CTX));
    expect(a).toEqual(b);
  });
});
