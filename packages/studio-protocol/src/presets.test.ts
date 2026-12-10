import { describe, expect, it } from "vitest";
import { StudioProtocolError } from "./errors.js";
import { parseStudioChatEditRequest, parseStudioChatRetryRequest, parseStudioChatSendRequest } from "./chat.js";
import { parseStudioProjectManifest } from "./manifest.js";
import {
  checkStudioBridgeConfigurable, checkStudioBridgeRecursionLimit, diffStudioPresetConfigs, mergeStudioPresetConfig, parseStudioPresetActivate, parseStudioPresetConfig, parseStudioPresetCreate, parseStudioPresetDefault,
  parseStudioPresetRef, parseStudioPresetUpdate, parseStudioPresetVersionParam, studioPresetJson, studioPresetRunOf
} from "./presets.js";
import { parseStudioEntryRunRequest } from "./thread.js";

function refused(read: () => unknown): StudioProtocolError {
  try { read(); } catch (error) { if (error instanceof StudioProtocolError) return error; throw error; }
  throw new Error("expected a refusal");
}

describe("Studio run presets protocol", () => {
  it.each([1e-7, 1e-6])("measures the exact configurable JSON.stringify boundary with number %s", (amount) => {
    const base = { options: { amount }, payload: "" };
    const overhead = new TextEncoder().encode(JSON.stringify(base)).byteLength;
    const exact = { ...base, payload: "x".repeat(65536 - overhead) };
    expect(new TextEncoder().encode(JSON.stringify(exact)).byteLength).toBe(65536);
    expect(() => checkStudioBridgeConfigurable(exact)).not.toThrow();
    expect(refused(() => checkStudioBridgeConfigurable({ ...exact, payload: exact.payload + "x" })))
      .toMatchObject({ status: 422, code: "invalid_context" });
  });

  it("rejects lone configurable surrogates recursively without rejecting valid Unicode pairs", () => {
    for (const lone of ["\ud800", "\udc00", "\ud800𐀀", "𐀀\udc00"]) {
      for (const configurable of [{ value: lone }, { [lone]: true }, { rows: [{ value: lone }] }, { rows: [{ [lone]: true }] }]) {
        expect(refused(() => checkStudioBridgeConfigurable(configurable)))
          .toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.metadata.configurable" } });
        expect(refused(() => checkStudioBridgeConfigurable(configurable, "$.config.configurable")))
          .toMatchObject({ status: 422, code: "invalid_context", details: { path: "$.config.configurable" } });
      }
    }
    expect(() => checkStudioBridgeConfigurable({ ["𐀀"]: ["􏿿", { value: "雪🚀" }] })).not.toThrow();
  });

  it("parses a configuration and names the path of what is wrong (422)", () => {
    const config = { model: "m", instructions: "Do.", tools: ["a"], metadata: { team: "x" }, context: { tier: "pro" }, nodes: { n: { t: 1 } } };
    expect(parseStudioPresetConfig(config)).toEqual(config);
    const cases: Array<[unknown, string]> = [
      [{ prompt: "x" }, "$.config.prompt"], [{ model: "" }, "$.config.model"], [{ tools: ["a", "a"] }, "$.config.tools[1]"],
      [{ tools: [1] }, "$.config.tools[0]"], [{ context: [] }, "$.config.context"], [{ nodes: { n: 1 } }, "$.config.nodes.n"],
      [{ nodes: { "bad id!": {} } }, "$.config.nodes"], [[], "$.config"]
    ];
    for (const [value, path] of cases) {
      const error = refused(() => parseStudioPresetConfig(value));
      expect([error.code, error.status, error.details?.path], JSON.stringify(value)).toEqual(["invalid_preset", 422, path]);
    }
  });

  it("parses the write requests and refuses unknown fields with 400", () => {
    expect(parseStudioPresetCreate({ name: "A", config: {}, default: true })).toEqual({ name: "A", config: {}, default: true });
    expect(refused(() => parseStudioPresetCreate({ name: " ", config: {} })).status).toBe(400);
    expect(refused(() => parseStudioPresetCreate({ name: "A" })).details).toEqual({ field: "config" });
    expect(refused(() => parseStudioPresetCreate({ name: "A", config: {}, extra: 1 })).status).toBe(400);
    expect(parseStudioPresetActivate({ version: 2 })).toEqual({ version: 2 });
    expect(refused(() => parseStudioPresetActivate({ version: 0 })).status).toBe(400);
    expect(parseStudioPresetDefault({ presetId: null })).toEqual({ presetId: null });
    expect(refused(() => parseStudioPresetDefault({})).status).toBe(400);
    expect(parseStudioPresetVersionParam("3", "from")).toBe(3);
    expect(refused(() => parseStudioPresetVersionParam("0", "from")).details).toEqual({ parameter: "from" });
  });

  it("a run or chat request may name a preset, pin a version, or ask for the entry as written", () => {
    expect(parseStudioPresetRef(undefined)).toBeUndefined();
    expect(parseStudioPresetRef(null)).toBeNull();
    expect(parseStudioPresetRef({ id: "p", version: 2 })).toEqual({ id: "p", version: 2 });
    expect(refused(() => parseStudioPresetRef({ id: "p", version: 1.5 })).status).toBe(400);
    expect(refused(() => parseStudioPresetRef("p")).status).toBe(400);
    expect(parseStudioEntryRunRequest({ input: "x", preset: { id: "p" } })).toEqual({ input: "x", preset: { id: "p" } });
    expect(parseStudioEntryRunRequest({ input: "x", preset: null })).toEqual({ input: "x", preset: null });
    expect(parseStudioEntryRunRequest({ input: "x" })).toEqual({ input: "x" });
    expect(parseStudioChatSendRequest({ message: "hi", preset: { id: "p" } })).toEqual({ message: "hi", preset: { id: "p" } });
    expect(parseStudioChatEditRequest({ message: "hi", preset: null })).toEqual({ message: "hi", preset: null });
    expect(parseStudioChatRetryRequest({})).toEqual({});
    expect(parseStudioChatRetryRequest({ preset: { id: "p", version: 1 } })).toEqual({ preset: { id: "p", version: 1 } });
  });

  it("diffs two versions one path per change, nested objects key by key, lists and text whole", () => {
    expect(diffStudioPresetConfigs(
      { instructions: "A", tools: ["x"], nodes: { n: { t: 0.5, s: "A" } }, metadata: { k: 1 } },
      { instructions: "B", tools: ["x", "y"], nodes: { n: { t: 0.2, s: "A" } }, context: { tier: "pro" } }
    )).toEqual([
      { path: "$.context", kind: "added", before: null, after: { tier: "pro" } },
      { path: "$.instructions", kind: "changed", before: "A", after: "B" },
      { path: "$.metadata", kind: "removed", before: { k: 1 }, after: null },
      { path: "$.nodes.n.t", kind: "changed", before: 0.5, after: 0.2 },
      { path: "$.tools", kind: "changed", before: ["x"], after: ["x", "y"] }
    ]);
    expect(diffStudioPresetConfigs({ nodes: { n: { a: 1, b: 2 } } }, { nodes: { n: { b: 2, a: 1 } } })).toEqual([]);
  });

  it("copies a version as JSON the same way every time, and reads a run's preset from its metadata", () => {
    const preset = { id: "p1", entryId: "support", name: "Ada", description: null };
    const version = { version: 2, config: { nodes: { b: { y: 1, x: 2 } }, instructions: "I" }, createdAt: "t", note: null };
    const text = studioPresetJson(preset, version);
    expect(text).toBe(studioPresetJson(preset, { ...version, config: { instructions: "I", nodes: { b: { x: 2, y: 1 } } } }));
    expect(JSON.parse(text)).toEqual({ config: version.config, entry: "support", id: "p1", preset: "Ada", version: 2 });
    expect(studioPresetRunOf({ studioPreset: { id: "p1", name: "Ada", version: 2, agents: { a: { model: "m" } } } }))
      .toEqual({ id: "p1", name: "Ada", version: 2, agents: { a: { model: "m" } } });
    expect(studioPresetRunOf({ studioPreset: { id: "p1" } })).toBeUndefined();
    expect(studioPresetRunOf(undefined)).toBeUndefined();
  });

  it("studioPresetRunOf reads only own properties: a polluted Object.prototype, an inherited studioPreset and an unsafe version give no preset", () => {
    const proto = Object.prototype as Record<string, unknown>;
    proto.studioPreset = { id: "polluted", name: "N", version: 9, agents: {} };
    try {
      expect(studioPresetRunOf({})).toBeUndefined();
      expect(studioPresetRunOf({ studioPreset: Object.create({ id: "p1", name: "Ada", version: 2 }) })).toBeUndefined();
      expect(studioPresetRunOf({ studioPreset: { id: "p1", name: "Ada", version: Number.MAX_SAFE_INTEGER + 2 } })).toBeUndefined();
    } finally { delete proto.studioPreset; }
  });

  it("a manifest entry may declare a context schema and node fields; a bad declaration is that entry's error", () => {
    const entry = { id: "a", kind: "agent", module: "./a.ts", export: "a" };
    const parsed = parseStudioProjectManifest({ entries: [
      { ...entry, contextSchema: { type: "object" }, configurable: { a: { type: "object", properties: { t: { type: "number" } } } } },
      { ...entry, id: "b", configurable: { a: { type: "object" } } },
      { ...entry, id: "c", contextSchema: "x" }
    ] });
    expect(parsed.entries.map((item) => (item.ok ? "ok" : item.path))).toEqual(["ok", "$.entries[1].configurable.a", "$.entries[2].contextSchema"]);
  });

  it("parses a preset update: every field optional, at least one of name, description, config, metadata", () => {
    expect(parseStudioPresetUpdate({ name: "x" })).toEqual({ name: "x" });
    expect(parseStudioPresetUpdate({ description: null, note: "n" })).toEqual({ description: null, note: "n" });
    expect(parseStudioPresetUpdate({ config: { instructions: "i" }, metadata: { a: 1 } })).toEqual({ config: { instructions: "i" }, metadata: { a: 1 } });
    for (const value of [{}, { note: "n" }]) {
      const error = refused(() => parseStudioPresetUpdate(value));
      expect([error.status, error.message]).toEqual([400, "an update needs at least one of name, description, config, metadata"]);
    }
    expect(refused(() => parseStudioPresetUpdate({ graphId: "g" })).message).toContain("does not take");
    expect(refused(() => parseStudioPresetUpdate({ name: "" })).status).toBe(400);
    expect(refused(() => parseStudioPresetUpdate({ description: 5 })).status).toBe(400);
    expect(refused(() => parseStudioPresetUpdate({ metadata: [] })).status).toBe(400);
    expect(refused(() => parseStudioPresetUpdate({ config: { color: "red" } })).status).toBe(422);
  });

  it("merges a patch into the active config: a key given replaces, metadata merges", () => {
    const active = { instructions: "a", tools: ["t"], metadata: { x: 1, y: 1 } };
    expect(mergeStudioPresetConfig(active, { config: { instructions: "b" } })).toEqual({ instructions: "b", tools: ["t"], metadata: { x: 1, y: 1 } });
    expect(mergeStudioPresetConfig(active, { metadata: { y: 2, z: 3 } })).toEqual({ instructions: "a", tools: ["t"], metadata: { x: 1, y: 2, z: 3 } });
    expect(mergeStudioPresetConfig(active, { config: { metadata: { q: 1 } }, metadata: { r: 2 } }).metadata).toEqual({ q: 1, r: 2 });
    expect(mergeStudioPresetConfig(active, { name: "n" })).toEqual(active);
    expect(active).toEqual({ instructions: "a", tools: ["t"], metadata: { x: 1, y: 1 } });
  });
});

describe("Studio recursion limit", () => {
  it("recursion-forward preset config accepts a positive integer up to 2147483647 and refuses the rest with the path", () => {
    for (const recursionLimit of [1, 7, 2147483647]) {
      expect(parseStudioPresetConfig({ recursionLimit })).toEqual({ recursionLimit });
    }
    for (const recursionLimit of [0, -1, 2147483648, 1.5, true, "7", null, [], {}]) {
      expect(refused(() => parseStudioPresetConfig({ recursionLimit }))).toMatchObject({ status: 422, code: "invalid_preset", details: { path: "$.config.recursionLimit" } });
    }
  });
  it("recursion-forward shared checker matches the bridge range and names the path", () => {
    for (const value of [1, 25, 2147483647]) expect(() => checkStudioBridgeRecursionLimit(value)).not.toThrow();
    for (const value of [0, -3, 2147483648, 1.5, true, false, "7", null, undefined, NaN, Infinity]) {
      expect(refused(() => checkStudioBridgeRecursionLimit(value))).toMatchObject({ status: 422, code: "invalid_run", details: { path: "$.metadata.recursionLimit" } });
    }
  });
  it("recursion-forward diff reports $.recursionLimit", () => {
    expect(diffStudioPresetConfigs({ recursionLimit: 5 }, { recursionLimit: 9 }).map((change) => change.path)).toEqual(["$.recursionLimit"]);
  });
});
