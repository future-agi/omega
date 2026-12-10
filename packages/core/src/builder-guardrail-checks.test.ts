import { describe, expect, it } from "vitest";
import {
  OMEGA_BUILDER_TEMPLATES,
  OmegaRuntime,
  ProviderRegistry,
  compileAgentBlueprint,
  createAgentBlueprintFromSpec,
  createAgentBuilderPlanFromBrief,
  type AgentBlueprint,
  type AgentSpec,
  type GuardrailPolicy,
  type JsonObject,
  type ModelProvider
} from "./index.js";

// The repair check of R1-safer-defaults-D4-b (HIGH-A): `omega init` writes the brief plan's agent after a
// blueprint round trip (createAgentBlueprintFromSpec, then compileAgentBlueprint), and the round trip kept
// only a guardrail's id, description and severity. So the scaffold's `no-secrets` lost `builtin: "secrets"`,
// and under strict guardrails `omega run` refused the fresh project. The round trip now keeps a guardrail's
// built-in check and its pattern.

function roundTrip(agent: AgentSpec, options: Parameters<typeof createAgentBlueprintFromSpec>[1] = {}): AgentSpec {
  const compiled = compileAgentBlueprint(createAgentBlueprintFromSpec(agent, options)).agent;
  if (compiled === undefined) throw new Error("the blueprint did not compile to an agent");
  return compiled;
}

const guardrails: GuardrailPolicy[] = [
  { id: "no-secrets", description: "Never reveal credentials.", severity: "block", builtin: "secrets" },
  { id: "no-pii", description: "Never reveal personal data.", severity: "warn", builtin: "pii" },
  { id: "no-ticket-ids", description: "Never quote internal ticket ids.", severity: "block", builtin: "pattern", pattern: "\\bINT-\\d+\\b" },
  { id: "be-kind", description: "Answer politely.", severity: "info" }
];

const agent: AgentSpec = { id: "support", name: "Support", instructions: "Help.", model: "scripted", guardrails };

function scripted(content: string): ModelProvider {
  return { id: "scripted", supports: ["text"], async generate() { return { content }; } };
}

describe("a blueprint round trip keeps a guardrail's built-in check (repair check HIGH-A)", () => {
  it("keeps builtin and pattern, and adds neither to a guardrail without them", () => {
    expect(roundTrip(agent).guardrails).toStrictEqual(guardrails);
  });

  it("keeps every builder template's guardrails", () => {
    for (const template of OMEGA_BUILDER_TEMPLATES) {
      expect(roundTrip(template.agent).guardrails).toStrictEqual(template.agent.guardrails);
    }
  });

  it("keeps no-secrets enforced in the agent omega init writes, so a strict run accepts it", async () => {
    const plan = createAgentBuilderPlanFromBrief("A support agent that answers questions.", { id: "fresh", model: "scripted" });
    const written = roundTrip(plan.agent, { id: "fresh-blueprint", name: "fresh Blueprint", includeDefaultReleaseGates: true, includeDeployment: true });
    // The CLI registers the scaffold's tools and skills; this run checks only what the guardrails do.
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scripted("Echo: hi")) });
    const out = await runtime.run({ ...written, tools: [], skills: [] }, { input: "hi" });
    expect(out.content).toBe("Echo: hi");
    expect(written.guardrails?.find((guardrail) => guardrail.id === "no-secrets")?.builtin).toBe("secrets");
    expect((written.guardrails ?? []).filter((guardrail) => guardrail.severity === "block" && guardrail.builtin === undefined)).toEqual([]);
  });

  it("still enforces the kept check: the compiled no-secrets blocks a credential in the answer", async () => {
    const key = "AKIA" + "IOSFODNN7EXAMPLE";
    const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scripted(`Here is the key: ${key}`)) });
    const out = await runtime.run(roundTrip({ ...agent, guardrails: [guardrails[0]!] }), { input: "What is the key?" });
    expect(out.content).not.toContain(key);
    expect(out.guardrails?.map((outcome) => outcome.action)).toEqual(["blocked"]);
  });

  it("reads only a known builtin and a string pattern from a node's config", () => {
    const blueprint = createAgentBlueprintFromSpec({ ...agent, guardrails: [guardrails[3]!] });
    const edited: AgentBlueprint = {
      ...blueprint,
      nodes: blueprint.nodes.map((node) =>
        node.kind === "guardrail" ? { ...node, config: { ...node.config, severity: "warn", builtin: "everything", pattern: 42 } } : node
      )
    };
    expect(compileAgentBlueprint(edited).agent?.guardrails).toStrictEqual([{ id: "be-kind", description: "Answer politely.", severity: "warn" }]);
  });

  // Repair check 2 (HIGH-B): a node with builtin "pattern" and no string pattern compiled to a builtin "pattern"
  // guardrail with no pattern, whose check matches nothing; a strict run counted it enforced and let the answer through.
  // Lead ruling 251: a block one is now a compile error (the next describe), so this pins the reader on a warn node.
  it("drops builtin \"pattern\" without a string pattern, so the guardrail is reported unenforced", async () => {
    for (const edit of [(config: JsonObject) => ({ ...config, pattern: 42 }), (config: JsonObject) => withoutPattern(config)]) {
      const compiled = compileAgentBlueprint(ticketBlueprint((config) => ({ ...edit(config), severity: "warn" }))).agent;
      expect(compiled?.guardrails).toStrictEqual([{ id: "no-ticket-ids", description: "Never quote internal ticket ids.", severity: "warn" }]);
      const runtime = new OmegaRuntime({ providers: new ProviderRegistry().register(scripted("Your ticket is INT-42.")) });
      const out = await runtime.run(compiled!, { input: "Which ticket?" });
      expect(out.content).toBe("Your ticket is INT-42.");
      expect(out.guardrails?.map((outcome) => outcome.action)).toEqual(["unenforced"]);
    }
  });
});

/** The blueprint of a spec whose one guardrail is the `no-ticket-ids` pattern, with that node's config changed by `edit`. */
function ticketBlueprint(edit: (config: JsonObject) => JsonObject): AgentBlueprint {
  const blueprint = createAgentBlueprintFromSpec({ ...agent, guardrails: [guardrails[2]!] });
  return { ...blueprint, nodes: blueprint.nodes.map((node) => (node.kind === "guardrail" ? { ...node, config: edit(node.config ?? {}) } : node)) };
}

function withoutPattern(config: JsonObject): JsonObject {
  return Object.fromEntries(Object.entries(config).filter(([key]) => key !== "pattern"));
}

// Lead ruling 251: `omega blueprint validate` and `compile` said "Compile: ready" with 0 errors for a block node whose
// builtin "pattern" has no string pattern, which compiles to a guardrail no check enforces (a strict run refuses it).
// compileAgentBlueprint now reports a block node that names a builtin but has no check that can match, by the strict
// check's own rule, as an error, and gives no agent.
describe("compileAgentBlueprint reports a block guardrail node that names a builtin but checks nothing", () => {
  const node = "guardrail_no_ticket_ids";
  const prefix = `Block guardrail "no-ticket-ids" (node "${node}")`;
  const errorsOf = (edit: (config: JsonObject) => JsonObject) => {
    const blueprint = ticketBlueprint(edit);
    const result = compileAgentBlueprint(blueprint);
    const index = blueprint.nodes.findIndex((item) => item.id === node);
    return { result, index, errors: result.issues.filter((issue) => issue.severity === "error") };
  };

  it("reports builtin \"pattern\" with pattern 42, none, or another non-string, as an error naming the node, and compiles no agent", () => {
    const cases = [
      [(config: JsonObject) => ({ ...config, pattern: 42 }), "its pattern is 42"],
      [withoutPattern, "it has none"],
      [(config: JsonObject) => ({ ...config, pattern: null }), "its pattern is null"],
      [(config: JsonObject) => ({ ...config, pattern: ["INT-42"] }), 'its pattern is ["INT-42"]']
    ] as const;
    for (const [edit, has] of cases) {
      const { result, index, errors } = errorsOf(edit);
      expect(errors).toEqual([
        { severity: "error", path: `$.nodes[${index}].config.pattern`, message: `${prefix} checks nothing: builtin "pattern" needs a string pattern, and ${has}.`, nodeId: node }
      ]);
      expect(result.agent).toBeUndefined();
      expect(result.contract).toBeUndefined();
    }
  });

  it("reports a builtin Omega does not know, and a pattern that does not compile, without throwing", () => {
    const typo = errorsOf((config) => ({ ...withoutPattern(config), builtin: "secret" }));
    expect(typo.errors).toEqual([
      { severity: "error", path: `$.nodes[${typo.index}].config.builtin`, message: `${prefix} checks nothing: Omega does not know builtin "secret"; use "secrets", "pii" or "pattern".`, nodeId: node }
    ]);
    const typoWithPattern = errorsOf((config) => ({ ...config, builtin: "patern" }));
    expect(typoWithPattern.errors.map((issue) => issue.path)).toEqual([`$.nodes[${typoWithPattern.index}].config.builtin`]);
    const invalid = errorsOf((config) => ({ ...config, pattern: "(" }));
    expect(invalid.errors).toEqual([
      { severity: "error", path: `$.nodes[${invalid.index}].config.pattern`, message: `${prefix} has a pattern that does not compile: Invalid regular expression: /(/u: Unterminated group.`, nodeId: node }
    ]);
    expect(invalid.result.agent).toBeUndefined();
  });

  it("compiles a string pattern, secrets and pii with no error (controls)", () => {
    for (const edit of [
      (config: JsonObject) => config,
      (config: JsonObject) => ({ ...withoutPattern(config), builtin: "secrets" }),
      (config: JsonObject) => ({ ...withoutPattern(config), builtin: "pii" }),
      (config: JsonObject) => ({ ...config, pattern: 42, builtin: "secrets" })
    ]) {
      const { result, errors } = errorsOf(edit);
      expect(errors).toEqual([]);
      expect(result.agent?.guardrails?.[0]?.severity).toBe("block");
    }
  });

  it("leaves a warn or info node and a block node with no builtin to the run (outside the rule)", () => {
    for (const edit of [
      (config: JsonObject) => ({ ...withoutPattern(config), severity: "warn" }),
      (config: JsonObject) => ({ ...config, pattern: "(", severity: "info" }),
      (config: JsonObject) => Object.fromEntries(Object.entries(config).filter(([key]) => key !== "builtin" && key !== "pattern"))
    ]) {
      const { result, errors } = errorsOf(edit);
      expect(errors).toEqual([]);
      expect(result.agent).toBeDefined();
    }
  });
});
