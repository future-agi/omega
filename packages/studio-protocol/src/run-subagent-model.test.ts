// A run's subagent model on the run request body: `subagentModelPolicy` (inherit, fixed, or an allowed list) and
// `subagentModelId`. Shapes are checked here as subagent_model_invalid naming the field; whether the model may run is the
// server's check. The server keeps the choice in metadata.studioSubagentModel and shows it as the run view's
// subagentModel; the OpenAPI document declares the same.

import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioEntryRunRequest } from "./thread.js";
import * as protocol from "./index.js";
import {
  STUDIO_SUBAGENT_MODEL_METADATA_KEY, parseStudioSubagentModelId, parseStudioSubagentModelPolicy, studioSubagentModelOf
} from "./run-model.js";
import { validateStudioJsonSchema } from "./conformance/json-schema.js";
import { studioOpenApiDocument } from "./conformance/openapi.js";

/** What a parser does with a body: its answer, or the refusal's code, status and details. */
function parsed(parse: () => unknown): unknown {
  try { return { ok: parse() }; } catch (error) {
    if (!(error instanceof StudioProtocolError)) throw error;
    return { refused: { code: error.code, status: error.status, details: error.details } };
  }
}

const refusedOn = (field: string) => ({ refused: { code: "subagent_model_invalid", status: 400, details: { field } } });

const VALID_REQUESTS: readonly Record<string, unknown>[] = [
  { subagentModelPolicy: { mode: "inherit" } },
  { subagentModelPolicy: { mode: "fixed" }, subagentModelId: "subagent-fast" },
  { subagentModelPolicy: { mode: "allowed-list", modelIds: ["subagent-fast", "subagent-deep"] } },
  { subagentModelPolicy: { mode: "allowed-list", modelIds: ["subagent-fast", "subagent-deep"] }, subagentModelId: "subagent-deep" },
  { subagentModelId: "subagent-fast" }
];

const BAD_POLICIES: readonly unknown[] = [
  null, "fixed", 1, [], ["inherit"], {}, { mode: "" }, { mode: "auto" }, { mode: "INHERIT" }, { mode: 1 },
  { mode: "allowed-list" }, { mode: "allowed-list", modelIds: [] }, { mode: "allowed-list", modelIds: "subagent-fast" },
  { mode: "allowed-list", modelIds: [""] }, { mode: "allowed-list", modelIds: [1] }, { mode: "allowed-list", modelIds: ["subagent fast"] },
  { mode: "allowed-list", modelIds: Array.from({ length: 101 }, (_, index) => `subagent-${index}`) },
  { mode: "inherit", extra: true }, { mode: "fixed", modelIds: ["subagent-fast"] }
];

const BAD_IDS: readonly unknown[] = ["", " x", "x y", "x\ny", "x\ty", "x".repeat(201), null, 1, {}, ["subagent-fast"]];

describe("run request subagent model", () => {
  it("a run request keeps each policy mode and id exactly as sent", () => {
    for (const fields of VALID_REQUESTS) {
      expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", ...fields })), JSON.stringify(fields)).toEqual({ ok: { input: "hello", ...fields } });
    }
  });

  it("(9) a run request returns the validated allow-list snapshot", () => {
    let modelId = "subagent-fast";
    const modelIds = [modelId];
    Object.defineProperty(modelIds, 0, { get: () => modelId });

    const request = parseStudioEntryRunRequest({ input: "hello", subagentModelPolicy: { mode: "allowed-list", modelIds } });
    modelId = "not a model id";
    expect(request.subagentModelPolicy).toEqual({ mode: "allowed-list", modelIds: ["subagent-fast"] });
  });

  it("a run request without the fields parses to exactly the same object as before", () => {
    const body = { input: "hello", model: "registered:alternative", reasoningEffort: "high", metadata: { a: 1 } };
    const answer = parseStudioEntryRunRequest(body);
    expect(answer).toEqual(body);
    expect(Object.keys(answer).sort()).toEqual(Object.keys(body).sort());
  });

  it("the thread run, batch item and cron run shapes take the same fields through the same parser", () => {
    for (const fields of VALID_REQUESTS) {
      expect(parseStudioEntryRunRequest({ input: "hello", entry: "default", ...fields })).toEqual({ input: "hello", entry: "default", ...fields });
      expect(parseStudioEntryRunRequest({ input: "hello", ...fields }, { streamFields: "cron" })).toEqual({ input: "hello", ...fields });
      expect(parseStudioEntryRunRequest({ input: "hello", ...fields }, { streamFields: "stream" })).toEqual({ input: "hello", ...fields });
    }
  });

  it("a bad policy shape is subagent_model_invalid 400 on subagentModelPolicy", () => {
    for (const subagentModelPolicy of BAD_POLICIES) {
      expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", subagentModelPolicy })), JSON.stringify(subagentModelPolicy)).toEqual(refusedOn("subagentModelPolicy"));
    }
  });

  it("each bad policy shape is refused with its own reason", () => {
    const reasonOf = (value: unknown): string => {
      try { parseStudioSubagentModelPolicy(value); } catch (error) { return (error as Error).message; }
      throw new Error(`expected a refusal of ${JSON.stringify(value)}`);
    };
    const cases: ReadonlyArray<readonly [unknown, string]> = [
      ["fixed", "subagentModelPolicy must be a plain object"],
      [{}, "subagentModelPolicy needs a mode"],
      [{ mode: "auto" }, 'subagentModelPolicy.mode must be "inherit", "fixed" or "allowed-list"'],
      [{ mode: "inherit", extra: true }, "an inherit subagentModelPolicy takes no field but mode"],
      [{ mode: "fixed", modelIds: ["subagent-fast"] }, "a fixed subagentModelPolicy takes no field but mode"],
      [{ mode: "allowed-list" }, "an allowed-list subagentModelPolicy needs modelIds"],
      [{ mode: "allowed-list", modelIds: ["subagent-fast"], extra: true }, "an allowed-list subagentModelPolicy takes no field but mode and modelIds"],
      [{ mode: "allowed-list", modelIds: "subagent-fast" }, "subagentModelPolicy.modelIds must be an array of model ids"],
      [{ mode: "allowed-list", modelIds: [] }, "subagentModelPolicy.modelIds must list 1 to 100 model ids"],
      [{ mode: "allowed-list", modelIds: ["subagent-fast", "subagent fast"] }, "subagentModelPolicy.modelIds[1] must be 1 to 200 characters with no whitespace"]
    ];
    for (const [value, reason] of cases) expect(reasonOf(value), JSON.stringify(value)).toBe(reason);
    expect(new Set(cases.map(([, reason]) => reason)).size).toBe(cases.length);
    // eslint-disable-next-line no-sparse-arrays
    expect(reasonOf({ mode: "allowed-list", modelIds: ["subagent-fast", , "subagent-deep"] })).toBe("subagentModelPolicy.modelIds[1] must be 1 to 200 characters with no whitespace");
  });

  it("a bad model id is subagent_model_invalid 400 on subagentModelId", () => {
    for (const subagentModelId of BAD_IDS) {
      expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", subagentModelPolicy: { mode: "fixed" }, subagentModelId })), JSON.stringify(subagentModelId)).toEqual(refusedOn("subagentModelId"));
      expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", subagentModelId })), JSON.stringify(subagentModelId)).toEqual(refusedOn("subagentModelId"));
    }
    expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", subagentModelId: "x".repeat(200) }))).toEqual({ ok: { input: "hello", subagentModelId: "x".repeat(200) } });
  });

  it("fixed without an id and inherit with an id are subagent_model_invalid 400 on subagentModelId", () => {
    expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", subagentModelPolicy: { mode: "fixed" } }))).toEqual(refusedOn("subagentModelId"));
    expect(parsed(() => parseStudioEntryRunRequest({ input: "hello", subagentModelPolicy: { mode: "inherit" }, subagentModelId: "subagent-fast" }))).toEqual(refusedOn("subagentModelId"));
  });

  it("a policy whose fields come from a polluted prototype is refused", () => {
    const inherited = Object.create({ mode: "inherit" }) as Record<string, unknown>;
    expect(parsed(() => parseStudioSubagentModelPolicy(inherited))).toEqual(refusedOn("subagentModelPolicy"));
    const list = Object.assign(Object.create({ modelIds: ["subagent-fast"] }) as Record<string, unknown>, { mode: "allowed-list" });
    expect(parsed(() => parseStudioSubagentModelPolicy(list))).toEqual(refusedOn("subagentModelPolicy"));
  });

  it("the field parsers return the value, or undefined when absent", () => {
    expect(parseStudioSubagentModelPolicy(undefined)).toBeUndefined();
    expect(parseStudioSubagentModelId(undefined)).toBeUndefined();
    expect(parseStudioSubagentModelPolicy({ mode: "fixed" })).toEqual({ mode: "fixed" });
    expect(parseStudioSubagentModelPolicy({ mode: "allowed-list", modelIds: ["subagent-fast"] })).toEqual({ mode: "allowed-list", modelIds: ["subagent-fast"] });
    expect(parseStudioSubagentModelId("subagent-deep")).toBe("subagent-deep");
    expect(parsed(() => parseStudioSubagentModelId("x y"))).toEqual(refusedOn("subagentModelId"));
  });

  it("the package index exports the new names", () => {
    expect(protocol.STUDIO_SUBAGENT_MODEL_METADATA_KEY).toBe("studioSubagentModel");
    expect(typeof protocol.studioSubagentModelOf).toBe("function");
    expect(typeof protocol.parseStudioSubagentModelPolicy).toBe("function");
    expect(typeof protocol.parseStudioSubagentModelId).toBe("function");
  });
});

describe("studioSubagentModelOf", () => {
  it("reads the server-written metadata key", () => {
    expect(STUDIO_SUBAGENT_MODEL_METADATA_KEY).toBe("studioSubagentModel");
    expect(studioSubagentModelOf({ studioSubagentModel: { policy: { mode: "inherit" } } })).toEqual({ policy: { mode: "inherit" } });
    expect(studioSubagentModelOf({ studioSubagentModel: { policy: { mode: "inherit" }, effective: "subagent-deep" } })).toEqual({ policy: { mode: "inherit" }, effective: "subagent-deep" });
    expect(studioSubagentModelOf({ studioSubagentModel: { policy: { mode: "fixed" }, requested: "subagent-fast", effective: "subagent-fast" } }))
      .toEqual({ policy: { mode: "fixed" }, requested: "subagent-fast", effective: "subagent-fast" });
    expect(studioSubagentModelOf({ studioSubagentModel: { policy: { mode: "allowed-list", modelIds: ["subagent-fast", "subagent-deep"] }, requested: "subagent-deep", effective: "subagent-deep" } }))
      .toEqual({ policy: { mode: "allowed-list", modelIds: ["subagent-fast", "subagent-deep"] }, requested: "subagent-deep", effective: "subagent-deep" });
  });

  it("is undefined for absent or malformed metadata", () => {
    expect(studioSubagentModelOf(undefined)).toBeUndefined();
    expect(studioSubagentModelOf({})).toBeUndefined();
    for (const value of [null, "fixed", [], {}, { policy: "fixed" }, { policy: { mode: "auto" } }, { policy: { mode: "allowed-list", modelIds: [] } },
      { policy: { mode: "fixed" }, requested: 1 }, { policy: { mode: "fixed" }, effective: "" }, { policy: { mode: "fixed" }, effective: "x y" }]) {
      expect(studioSubagentModelOf({ studioSubagentModel: value as never }), JSON.stringify(value)).toBeUndefined();
    }
  });

  it("reads own fields only and ignores a polluted prototype", () => {
    const prototype = Object.prototype as Record<string, unknown>;
    prototype.studioSubagentModel = { policy: { mode: "inherit" }, effective: "subagent-deep" };
    prototype.policy = { mode: "fixed" };
    prototype.requested = "subagent-evil";
    prototype.effective = "subagent-evil";
    prototype.mode = "inherit";
    prototype.modelIds = ["subagent-evil"];
    try {
      expect(studioSubagentModelOf({})).toBeUndefined();
      expect(studioSubagentModelOf({ studioSubagentModel: {} })).toBeUndefined();
      expect(studioSubagentModelOf({ studioSubagentModel: { policy: {} } })).toBeUndefined();
      expect(studioSubagentModelOf({ studioSubagentModel: { policy: { mode: "allowed-list" } } })).toBeUndefined();
      expect(studioSubagentModelOf({ studioSubagentModel: { policy: { mode: "fixed" } } })).toEqual({ policy: { mode: "fixed" } });
    } finally {
      for (const key of ["studioSubagentModel", "policy", "requested", "effective", "mode", "modelIds"]) delete prototype[key];
    }
    const inherited = Object.create({ studioSubagentModel: { policy: { mode: "inherit" } } }) as Record<string, never>;
    expect(studioSubagentModelOf(inherited)).toBeUndefined();
  });
});

describe("OpenAPI subagent model", () => {
  const document = studioOpenApiDocument();
  const component = (name: string) => ({ $ref: `#/components/schemas/${name}` });

  it("StudioEntryRunRequest declares subagentModelPolicy and subagentModelId", () => {
    const schemas = (document.components as { schemas: Record<string, { properties?: Record<string, unknown> }> }).schemas;
    expect(schemas.StudioEntryRunRequest!.properties!.subagentModelPolicy).toBeDefined();
    expect(schemas.StudioEntryRunRequest!.properties!.subagentModelId).toBeDefined();
    for (const fields of VALID_REQUESTS) {
      expect(validateStudioJsonSchema(component("StudioEntryRunRequest"), { input: "hello", ...fields }, document), JSON.stringify(fields)).toEqual([]);
      expect(validateStudioJsonSchema(component("StudioThreadRunRequest"), { input: "hello", ...fields }, document), JSON.stringify(fields)).toEqual([]);
      expect(validateStudioJsonSchema(component("StudioRunBatchRequest"), { runs: [{ input: "hello", ...fields }] }, document), JSON.stringify(fields)).toEqual([]);
    }
    for (const subagentModelPolicy of [{ mode: "auto" }, { mode: "allowed-list" }, { mode: "allowed-list", modelIds: [] }, { mode: "inherit", extra: true }, "fixed"]) {
      expect(validateStudioJsonSchema(component("StudioEntryRunRequest"), { input: "hello", subagentModelPolicy }, document), JSON.stringify(subagentModelPolicy)).not.toEqual([]);
    }
    for (const subagentModelId of ["", "x y", "x".repeat(201), 1]) {
      expect(validateStudioJsonSchema(component("StudioEntryRunRequest"), { input: "hello", subagentModelId }, document), JSON.stringify(subagentModelId)).not.toEqual([]);
    }
  });

  it("StudioRunView declares subagentModel", () => {
    const schemas = (document.components as { schemas: Record<string, { properties?: Record<string, unknown> }> }).schemas;
    const property = schemas.StudioRunView!.properties!.subagentModel as Record<string, unknown> | undefined;
    expect(property).toBeDefined();
    for (const value of [
      { policy: { mode: "inherit" } },
      { policy: { mode: "inherit" }, effective: "subagent-deep" },
      { policy: { mode: "fixed" }, requested: "subagent-fast", effective: "subagent-fast" },
      { policy: { mode: "allowed-list", modelIds: ["subagent-fast"] }, requested: "subagent-fast", effective: "subagent-fast" }
    ]) expect(validateStudioJsonSchema(property!, value, document), JSON.stringify(value)).toEqual([]);
    for (const value of [{}, { policy: { mode: "auto" } }, { policy: { mode: "fixed" }, source: "run" }]) {
      expect(validateStudioJsonSchema(property!, value, document), JSON.stringify(value)).not.toEqual([]);
    }
  });
});

describe("(9) Studio allow-list parsing snapshots validated entries", () => {
  it("(9) reads an accessor-backed entry once and returns that same validated value", () => {
    const modelIds = ["subagent-fast"];
    let reads = 0;
    Object.defineProperty(modelIds, 0, { get: () => ++reads === 1 ? "subagent-fast" : "not a model id" });

    const policy = parseStudioSubagentModelPolicy({ mode: "allowed-list", modelIds });
    expect({ policy, reads }, "the output should contain the once-read value that was validated").toEqual({
      policy: { mode: "allowed-list", modelIds: ["subagent-fast"] }, reads: 1
    });
  });
});
