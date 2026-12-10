import { describe, expect, it } from "vitest";
import { BRIDGE_PROTOCOL, BridgeProtocolError, isReplayNamespace, parseDescription } from "./protocol.js";

const describeBody = (extra: Record<string, unknown> = {}) => ({
  protocol: BRIDGE_PROTOCOL,
  agent: { language: "python", version: "3.11.2" },
  entries: [{ id: "agent", ...extra }]
});

describe("describe optionalEnv", () => {
  it("omits a missing field, preserving the old shape and empty fallback", () => {
    const [entry] = parseDescription(describeBody()).entries;
    expect(entry).toEqual({ id: "agent", label: "agent", framework: null, state: "replay", streams: [], interrupts: false, requiredEnv: [] });
    expect(Object.hasOwn(entry!, "optionalEnv")).toBe(false);
    expect(entry!.optionalEnv ?? []).toEqual([]);
  });

  it("preserves and copies provided names without requiring configured values", () => {
    const optionalEnv = ["EXAMPLE_OPTIONAL_VALUE", "mixed_Case9", "_X1", "A".repeat(128)];
    const [entry] = parseDescription(describeBody({ optionalEnv })).entries;
    expect(entry!.requiredEnv).toEqual([]);
    expect(entry!.optionalEnv).toEqual(optionalEnv);
    expect(entry!.optionalEnv).not.toBe(optionalEnv);
    optionalEnv.push("ADDED_LATER");
    expect(entry!.optionalEnv).not.toContain("ADDED_LATER");
  });

  it("keeps an explicitly empty list as its own copied field", () => {
    const optionalEnv: string[] = [];
    const [entry] = parseDescription(describeBody({ optionalEnv })).entries;
    expect(Object.hasOwn(entry!, "optionalEnv")).toBe(true);
    expect(entry!.optionalEnv).toEqual([]);
    expect(entry!.optionalEnv).not.toBe(optionalEnv);
  });

  it.each([
    { name: "null", optionalEnv: null },
    { name: "string", optionalEnv: "EXAMPLE_OPTIONAL_VALUE" },
    { name: "object", optionalEnv: {} },
    { name: "number item", optionalEnv: [42] },
    { name: "null item", optionalEnv: [null] },
    { name: "empty name", optionalEnv: [""] },
    { name: "leading digit", optionalEnv: ["1NAME"] },
    { name: "hyphen", optionalEnv: ["NOT-A-NAME"] },
    { name: "space", optionalEnv: ["HAS SPACE"] },
    { name: "too long", optionalEnv: ["A".repeat(129)] },
    { name: "FI prefix", optionalEnv: ["FI_EXAMPLE"] },
    { name: "mixed-case FI prefix", optionalEnv: ["fI_EXAMPLE"] },
    { name: "OMEGA prefix", optionalEnv: ["OMEGA_EXAMPLE"] },
    { name: "mixed-case OMEGA prefix", optionalEnv: ["oMeGa_EXAMPLE"] },
    { name: "PYTHON prefix", optionalEnv: ["PYTHONPATH"] },
    { name: "mixed-case PYTHON prefix", optionalEnv: ["pYtHoN_EXAMPLE"] }
  ])("rejects $name", ({ optionalEnv }) => {
    const parse = () => parseDescription(describeBody({ optionalEnv }));
    expect(parse).toThrow(BridgeProtocolError);
    expect(parse).toThrow("optionalEnv that is not a list of permitted variable names");
  });
});

describe("describe build metadata size", () => {
  const entries = (...builds: unknown[]) => parseDescription({ protocol: "omega-bridge/1", agent: { language: "python", version: "3.12.3" },
    entries: builds.map((build, index) => ({ id: `e${index}`, framework: "langgraph", state: "native", ...(build === undefined ? {} : { build }) })) }).entries;

  it("one oversized build marks only its own entry unloadable and keeps every other entry and its build", () => {
    const small = { base_image: "python:3.12", dockerfile_lines: ["RUN true"] };
    const huge = { dockerfile_lines: Array.from({ length: 400 }, () => "x".repeat(4096)) };
    const [first, second, third] = entries(small, huge, undefined);
    expect(first!.build).toEqual(small);
    expect(second!.loadError).toMatchObject({ code: "build_too_large" });
    expect(Object.hasOwn(second!, "build")).toBe(false);
    expect(Object.hasOwn(third!, "build")).toBe(false);
    expect(third!.loadError).toBeUndefined();
  });

  it("accepts a build as large as the child can emit (256 dockerfile_lines of 4096 characters)", () => {
    const largest = { dockerfile_lines: Array.from({ length: 256 }, () => "x".repeat(4096)) };
    const [entry] = entries(largest);
    expect(entry!.build).toEqual(largest);
    expect(entry!.loadError).toBeUndefined();
  });
});

describe("describe build metadata", () => {
  it("carries a child-validated build object through untouched and omits it when absent", () => {
    const build = { dependencies: { local: [".", "./libs/shared"], requirements: ["httpx"] }, base_image: "python:3.12", ui: { agent: "./ui.tsx" } };
    const [entry] = parseDescription(describeBody({ build })).entries;
    expect(entry!.build).toEqual(build);
    expect(Object.hasOwn(parseDescription(describeBody()).entries[0]!, "build")).toBe(false);
  });

  it.each([null, "x", [], 3])("refuses a build that is not an object: %j", (build) => {
    expect(() => parseDescription(describeBody({ build }))).toThrow(BridgeProtocolError);
  });
});

describe("describe subgraphReplay", () => {
  it("is kept only beside checkpointReplay and refuses other values", () => {
    const [entry] = parseDescription(describeBody({ checkpointReplay: "idle-root-sdk-v1", subgraphReplay: "declared-subgraph-v1" })).entries;
    expect(entry!.subgraphReplay).toBe("declared-subgraph-v1");
    expect(Object.hasOwn(parseDescription(describeBody({ subgraphReplay: "declared-subgraph-v1" })).entries[0]!, "subgraphReplay")).toBe(false);
    expect(() => parseDescription(describeBody({ checkpointReplay: "idle-root-sdk-v1", subgraphReplay: "yes" }))).toThrow(BridgeProtocolError);
  });
  it.each([["sub", true], ["a|b", true], ["sub:task1", false], ["a|b:t", false], ["", false], ["a::b", false], [":x", false], ["a|", false]])("isReplayNamespace(%j) is %s", (value, ok) => {
    expect(isReplayNamespace(value)).toBe(ok);
  });
});
