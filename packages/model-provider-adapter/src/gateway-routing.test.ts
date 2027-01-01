import { describe, expect, it } from "vitest";
import type { ModelRequest, ModelToolSchema } from "@omega/core";
import {
  OMEGA_DYNAMIC_SESSION_PLACEHOLDER,
  OMEGA_EVAL_FLEX_HEADER,
  OMEGA_SESSION_ID_HEADER,
  OMEGA_SURFACE_HEADER,
  buildOmegaGatewayRoutingHeaders,
  canonicalizeJsonForPromptCache,
  computePromptPrefixFingerprint,
  measurePrefixCacheOverlapRatio,
  mergeGatewayRoutingHeaders,
  pinModelRequestPrefixForCache,
  resolveOmegaGatewayRoutingFromEnv,
} from "./gateway-routing.js";

function makeRequest(
  tools: readonly ModelToolSchema[],
  extraMessages: ModelRequest["messages"] = [],
): ModelRequest {
  const staticSystem =
    "You are Omega, a coding assistant working in a verified repository workspace. " +
    "Follow the repository architecture, run targeted tests before claiming completion, " +
    "and keep all public contracts strictly open-core safe. ".repeat(16);
  return {
    agent: { id: "omega-tui", name: "Omega TUI", instructions: staticSystem, model: "gateway" },
    messages: [
      { role: "system", content: staticSystem },
      { role: "user", content: "Inspect the codebase and list test files." },
      ...extraMessages,
    ],
    tools,
    modalities: ["text"],
  };
}

describe("buildOmegaGatewayRoutingHeaders & env resolution", () => {
  it("emits public TUI headers with dynamic session placeholder when sessionId is omitted", () => {
    expect(buildOmegaGatewayRoutingHeaders({ surface: "omega_tui" })).toEqual({
      [OMEGA_SURFACE_HEADER]: "omega_tui",
      [OMEGA_SESSION_ID_HEADER]: OMEGA_DYNAMIC_SESSION_PLACEHOLDER,
    });
  });

  it("emits public eval headers with sticky session id and optional flex routing", () => {
    expect(
      buildOmegaGatewayRoutingHeaders({
        surface: "omega_eval",
        sessionId: "eval-suite-42",
        evalFlex: true,
      }),
    ).toEqual({
      [OMEGA_SURFACE_HEADER]: "omega_eval",
      [OMEGA_SESSION_ID_HEADER]: "eval-suite-42",
      [OMEGA_EVAL_FLEX_HEADER]: "1",
    });
  });

  it("refuses X-Omega-Eval-Flex on omega_tui and rejects header injection characters", () => {
    expect(() => buildOmegaGatewayRoutingHeaders({ surface: "omega_tui", evalFlex: true })).toThrow(
      /X-Omega-Eval-Flex/,
    );
    expect(() =>
      buildOmegaGatewayRoutingHeaders({ surface: "omega_tui", sessionId: "bad\r\nX-Injected: 1" }),
    ).toThrow(/CR, LF/);
    expect(() =>
      buildOmegaGatewayRoutingHeaders({ surface: "other" as unknown as "omega_tui" }),
    ).toThrow(/Unsupported Omega gateway surface/);
  });

  it("resolves env routing defaults and merges caller overrides case-insensitively", () => {
    const resolved = resolveOmegaGatewayRoutingFromEnv({
      OMEGA_GATEWAY_SURFACE: "omega_eval",
      OMEGA_SESSION_ID: "env-session-7",
      OMEGA_EVAL_FLEX: "1",
    });
    expect(resolved).toEqual({
      surface: "omega_eval",
      sessionId: "env-session-7",
      evalFlex: true,
    });
    const merged = mergeGatewayRoutingHeaders(resolved, {
      "x-omega-session-id": "explicit-override",
      "x-custom": "kept",
    });
    expect(merged).toEqual({
      [OMEGA_SURFACE_HEADER]: "omega_eval",
      "x-omega-session-id": "explicit-override",
      [OMEGA_EVAL_FLEX_HEADER]: "1",
      "x-custom": "kept",
    });
  });
});

describe("prefix-cache pinning (static system-prompt + canonical tool-schema ordering)", () => {
  it("produces identical prompt prefix fingerprints regardless of tool registration order or JSON key order", () => {
    const toolA1: ModelToolSchema = {
      name: "shell.exec",
      description: "Run a shell command",
      inputSchema: {
        type: "object",
        required: ["cmd"],
        properties: {
          timeoutMs: { type: "number" },
          cmd: { type: "string" },
        },
      },
    };
    const toolB1: ModelToolSchema = {
      name: "file.read",
      description: "Read a file",
      inputSchema: {
        properties: { path: { type: "string" }, startLine: { type: "number" } },
        type: "object",
        required: ["path"],
      },
    };

    const toolA2: ModelToolSchema = {
      name: "shell.exec",
      description: "Run a shell command",
      inputSchema: {
        properties: {
          cmd: { type: "string" },
          timeoutMs: { type: "number" },
        },
        required: ["cmd"],
        type: "object",
      },
    };
    const toolB2: ModelToolSchema = {
      name: "file.read",
      description: "Read a file",
      inputSchema: {
        required: ["path"],
        type: "object",
        properties: { startLine: { type: "number" }, path: { type: "string" } },
      },
    };

    const req1 = makeRequest([toolA1, toolB1]);
    const req2 = makeRequest([toolB2, toolA2]);

    const pinned1 = pinModelRequestPrefixForCache(req1, { sessionId: "sess-sticky-1" });
    const pinned2 = pinModelRequestPrefixForCache(req2, { sessionId: "sess-sticky-1" });

    expect(pinned1.tools!.map((t) => t.name)).toEqual(["file.read", "shell.exec"]);
    expect(pinned2.tools!.map((t) => t.name)).toEqual(["file.read", "shell.exec"]);
    expect(JSON.stringify(pinned1.tools)).toBe(JSON.stringify(pinned2.tools));
    expect(pinned1.promptCache?.key).toBe("sess-sticky-1");
    expect(computePromptPrefixFingerprint(req1)).toBe(computePromptPrefixFingerprint(req2));
  });

  it("keeps multi-turn prefix cache overlap >= 85% across consecutive turns", () => {
    const tools: ModelToolSchema[] = [
      {
        name: "workspace.search",
        description: "Search files in the repository workspace with regex or substring filters.",
        inputSchema: {
          type: "object",
          properties: {
            query: { type: "string" },
            include: { type: "array", items: { type: "string" } },
          },
          required: ["query"],
        },
      },
      {
        name: "file.edit",
        description: "Apply targeted search-and-replace edits to a workspace file.",
        inputSchema: {
          type: "object",
          properties: {
            path: { type: "string" },
            target: { type: "string" },
            replacement: { type: "string" },
          },
          required: ["path", "target", "replacement"],
        },
      },
    ];

    const turn1 = makeRequest(tools);
    const turn2 = makeRequest([...tools].reverse(), [
      { role: "assistant", content: "Found 12 test files." },
      { role: "user", content: "Run the targeted unit tests." },
    ]);
    const overlap = measurePrefixCacheOverlapRatio(turn1, turn2);
    expect(overlap).toBeGreaterThanOrEqual(0.85);
  });

  it("drops prototype pollution keys when canonicalizing schemas", () => {
    const dirty = JSON.parse('{"b":1,"__proto__":{"polluted":true},"a":2}') as Record<
      string,
      unknown
    >;
    const clean = canonicalizeJsonForPromptCache(dirty as never) as Record<string, unknown>;
    expect(Object.keys(clean)).toEqual(["a", "b"]);
    expect(({} as { polluted?: boolean }).polluted).toBeUndefined();
  });

  it("preserves legitimate constructor and prototype schema keys in cache fingerprints", () => {
    const base = makeRequest([
      {
        name: "schema.check",
        description: "Validate JSON object keys",
        inputSchema: {
          type: "object",
          properties: {
            constructor: { type: "string" },
            prototype: { type: "string" },
          },
        },
      },
    ]);
    const altered = makeRequest([
      {
        name: "schema.check",
        description: "Validate JSON object keys",
        inputSchema: {
          type: "object",
          properties: {
            constructor: { type: "number" },
            prototype: { type: "boolean" },
          },
        },
      },
    ]);
    expect(computePromptPrefixFingerprint(base)).not.toBe(
      computePromptPrefixFingerprint(altered),
    );
  });
});
