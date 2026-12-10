import { describe, expect, it } from "vitest";
import { type ToolDefinition, type ToolExecutionContext } from "@omega/core";
import * as profiles from "./profiles.js";
import { hashOmegaAgentCompositionJson } from "./parity.js";
import { createHarnessRuntimeComposition } from "./runtime-composition.js";
import { buildHarnessToolkit, narrowTools } from "./toolkit.js";

// Namespace lookups let the tests-only checkpoint fail assertions, not module collection.
type SessionProfile = profiles.HarnessProfile & {
  readonly pythonSession?: { readonly mode: "alongside" | "replace"; readonly protocol: string };
};
const factories = profiles as unknown as {
  pythonSessionProfile?: () => SessionProfile;
  pythonSessionReplaceProfile?: () => SessionProfile;
};
const protocol = "omega-python-session/v1";
const removed = ["terminal_exec", "shell", "file_read", "file_write", "file_list", "file_delete", "file_move", "edit_file", "grep", "find_files"];
const pythonTool: ToolDefinition = {
  name: "python_session", description: "Persistent Python cells",
  inputSchema: { type: "object", properties: {} },
  annotations: { risk: "high", destructive: true },
  execute: () => ({ ok: true })
};

function sessionProfile(replace = false): SessionProfile {
  const factory = replace ? factories.pythonSessionReplaceProfile : factories.pythonSessionProfile;
  expect(typeof factory).toBe("function");
  return factory!();
}
function toolkit(mode: "alongside" | "replace") {
  const options = { webSearch: false, pythonSession: { mode, tool: pythonTool } };
  return buildHarnessToolkit(options).tools;
}
function fingerprint(profile: profiles.HarnessProfile): string {
  return createHarnessRuntimeComposition({ profile }).provenance.profileFingerprint;
}

for (const [id, mode, replace] of [
  ["python-session-v1", "alongside", false],
  ["python-session-v1-replace", "replace", true]
] as const) {
  describe(id, () => {
    it("inherits exactly long-horizon plus the declared session configuration", () => {
      expect(sessionProfile(replace)).toStrictEqual({
        ...profiles.longHorizonProfile(), id, pythonSession: { mode, protocol }
      });
    });
    it("resolves its id and composed organ ablations", () => {
      expect(() => profiles.resolveProfile(id)).not.toThrow();
      expect(profiles.resolveProfile(id)).toStrictEqual(sessionProfile(replace));
      expect(profiles.resolveProfile(`${id}~no-foraging`)).toStrictEqual(profiles.ablate(sessionProfile(replace), "foraging"));
    });
  });
}

it("re-exports both factories through the agent and package barrels", async () => {
  for (const entry of [await import("./index.js"), await import("../index.js")]) {
    expect(entry).toHaveProperty("pythonSessionProfile", factories.pythonSessionProfile);
    expect(entry).toHaveProperty("pythonSessionReplaceProfile", factories.pythonSessionReplaceProfile);
  }
}, 60_000);

it("includes both session ids in unknown-profile guidance", () => {
  expect(() => profiles.resolveProfile("unknown-profile")).toThrow(/python-session-v1.*python-session-v1-replace/);
});

it("keeps full lean and long-horizon fingerprints on the legacy identity document", () => {
  for (const profile of [profiles.fullProfile(), profiles.leanProfile(), profiles.longHorizonProfile()]) {
    // Frozen field list from BASE: an absent new option must not become a null identity member.
    const legacy = JSON.parse(JSON.stringify({
      id: profile.id, maxTurns: profile.maxTurns, toolConcurrency: profile.toolConcurrency,
      completionInstructionsHash: hashOmegaAgentCompositionJson(profile.completionInstructions ?? null),
      verificationMode: profile.verificationMode ?? null, webSearch: profile.webSearch,
      ...(profile.toolOutputChars !== undefined ? { toolOutputChars: profile.toolOutputChars } : {}),
      organs: profile.organs, governance: profile.governance,
      memoryMode: profile.memory.persistDir === undefined ? "fresh-per-task" : "durable-cross-task",
      society: profile.society,
      executedVerification: { isolationUnavailable: "not-applicable", verifierImplementationId: "not-applicable" }
    }));
    expect(fingerprint(profile)).toBe(hashOmegaAgentCompositionJson(legacy));
    expect(profile).not.toHaveProperty("pythonSession");
  }
});

it("fingerprints session mode and protocol independently of the profile id", () => {
  const profile = sessionProfile();
  const replace: SessionProfile = { ...profile, pythonSession: { mode: "replace", protocol } };
  const otherProtocol: SessionProfile = { ...profile, pythonSession: { mode: "alongside", protocol: "other-protocol" } };
  expect(fingerprint(profile)).not.toBe(fingerprint(replace));
  expect(fingerprint(profile)).not.toBe(fingerprint(otherProtocol));
});

it("alongside retains every existing tool and adds python_session", () => {
  const before = buildHarnessToolkit({ webSearch: false }).tools.map((tool) => tool.name);
  const after = toolkit("alongside").map((tool) => tool.name);
  expect(after).toContain("python_session");
  expect(after).toEqual(expect.arrayContaining(before));
  expect(after).toEqual(expect.arrayContaining(removed));
});

it("replace removes all ten file and shell tools but retains other capabilities", () => {
  const tools = toolkit("replace").map((tool) => tool.name);
  expect(tools).toContain("python_session");
  expect(tools).toContain("fetch_url");
  expect(tools).toContain("tool_search");
  for (const name of removed) expect(tools).not.toContain(name);
});

it("replace tool_search does not advertise any removed tool", async () => {
  const tools = toolkit("replace");
  const search = tools.find((tool) => tool.name === "tool_search")!;
  for (const name of removed) {
    const response = await search.execute({ query: name, limit: 100 }, {} as ToolExecutionContext);
    const result = response as { results: Array<{ name: string }> };
    expect(result.results.map((entry) => entry.name)).not.toContain(name);
  }
  const response = await search.execute({ query: "python_session", limit: 100 }, {} as ToolExecutionContext);
  expect(response).toMatchObject({ results: expect.arrayContaining([expect.objectContaining({ name: "python_session" })]) });
});

it("task allowlists stay authoritative after replacement", () => {
  const tools = toolkit("replace");
  expect(() => narrowTools(tools, ["shell"])).toThrow(/unknown tool/);
  expect(narrowTools(tools, ["python_session"]).map((tool) => tool.name)).toEqual(["python_session"]);
  expect(narrowTools(tools, [])).toEqual([]);
});
