// The opt-in phantom-completion check of the model skeptic's "auto" eligibility: a follow-up turn that
// claims a state change no tool call in the conversation backs is judged; a recap of an earlier change,
// a reply with no claim, and every turn with the option off abstain as the default eligibility does.
import { describe, expect, it } from "vitest";
import {
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  defineTool,
  type AgentSpec,
  type Message,
  type ModelProvider,
  type ModelRequest,
  type ModelResponse
} from "@omega/core";
import { buildOrgans } from "./organs.js";
import { fullProfile, type ModelSkepticAdversarialVerifyConfig } from "./profiles.js";

function makeTools() {
  return [
    {
      ...defineTool({
        name: "get_reservation",
        description: "Read reservation details",
        inputSchema: { type: "object", properties: { reservation_id: { type: "string" } } },
        annotations: { readOnly: true, approval: { mode: "never" } },
        execute: async () => JSON.stringify({ reservation_id: "R1", date: "2026-05-03" })
      }),
      mutating: false
    },
    {
      ...defineTool({
        name: "update_reservation",
        description: "Change a reservation",
        inputSchema: { type: "object", properties: { reservation_id: { type: "string" } } },
        annotations: { approval: { mode: "never" } },
        execute: async () => JSON.stringify({ reservation_id: "R1", date: "2026-05-05" })
      }),
      mutating: true
    }
  ];
}

/** The profile's own organ wiring on a core runtime whose `RunInput.history` carries the earlier turns. */
async function runFollowUp(opts: {
  readonly answer: string;
  readonly history: Message[];
  readonly phantomCheck?: boolean;
}) {
  const calls: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "openrouter:google/gemini-3.5-flash",
    supports: ["text"],
    honorsMaxOutputTokens: true,
    limits: { outputTokens: { value: 16_384, source: "builtin" } },
    async generate(request) {
      calls.push({ ...request, messages: [...request.messages] });
      if (request.agent.id.includes("skeptic")) return { content: "VERDICT: WRONG\nFLAW: no tool call changed the reservation" };
      return { content: opts.answer } satisfies ModelResponse;
    }
  };
  const base = fullProfile({ webSearch: false, maxTurns: 20 });
  const declared = base.organs.adversarialVerify;
  if (declared === false || declared.mode === "executed_spec") throw new Error("fullProfile() declares the model skeptic");
  const adversarialVerify: ModelSkepticAdversarialVerifyConfig = {
    ...declared,
    ...(opts.phantomCheck !== undefined ? ({ phantomCheck: opts.phantomCheck } as ModelSkepticAdversarialVerifyConfig) : {})
  };
  const wiring = buildOrgans({
    organs: { ...base.organs, foraging: false, toolForgeEngine: false, adversarialVerify },
    provider,
    env: {}
  });
  const tools = new ToolRegistry();
  for (const tool of makeTools()) tools.register(tool as never);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools,
    maxTurns: 12,
    adversarialVerify: wiring.adversarialVerify!
  });
  const agent: AgentSpec = {
    id: "support-agent",
    name: "Support agent",
    model: provider.id,
    instructions: "Support agent.",
    tools: makeTools().map((tool) => tool.name),
    sandbox: { mode: "none" }
  };
  const out = await runtime.run(agent, { input: "Yes, proceed.", history: opts.history });
  return {
    out,
    calls,
    verification: out.metadata?.adversarialVerification,
    skepticCalls: calls.filter((c) => c.agent.id.includes("skeptic"))
  };
}

const CONFIRMATION_HISTORY: Message[] = [
  { role: "user", content: "Change my flight to the 5th." },
  { role: "assistant", content: "", toolCalls: [{ id: "h1", name: "get_reservation", arguments: { reservation_id: "R1" } }] },
  { role: "tool", toolCallId: "h1", content: "{\"reservation_id\":\"R1\",\"date\":\"2026-05-03\"}" },
  { role: "assistant", content: "Reservation R1 is on the 3rd. Shall I move it to the 5th?" }
];

const CHANGED_HISTORY: Message[] = [
  { role: "user", content: "Change my flight to the 5th." },
  { role: "assistant", content: "", toolCalls: [{ id: "h1", name: "update_reservation", arguments: { reservation_id: "R1" } }] },
  { role: "tool", toolCallId: "h1", content: "{\"reservation_id\":\"R1\",\"date\":\"2026-05-05\"}" },
  { role: "assistant", content: "Reservation R1 is on the 5th." }
];

const PHANTOM_CLAIM = "I have changed your flight to the 5th. Your reservation R1 is all set.";

describe("model skeptic phantomCheck (opt-in)", () => {
  it("judges a follow-up claim of a change that no tool call in the conversation made", async () => {
    const r = await runFollowUp({ answer: PHANTOM_CLAIM, history: CONFIRMATION_HISTORY, phantomCheck: true });
    expect(r.skepticCalls.length).toBeGreaterThan(0);
    expect(r.verification).toMatchObject({ status: "refuted" });
  });

  it("abstains on a recap after an earlier turn's successful change", async () => {
    const r = await runFollowUp({
      answer: "As done earlier, I updated reservation R1 to the 5th.",
      history: CHANGED_HISTORY,
      phantomCheck: true
    });
    expect(r.skepticCalls).toHaveLength(0);
    expect(r.verification).toMatchObject({ status: "abstained", capability: "effectful_work" });
  });

  it("abstains on a follow-up reply that claims no change", async () => {
    const r = await runFollowUp({
      answer: "Reservation R1 is on the 3rd, in economy.",
      history: CONFIRMATION_HISTORY,
      phantomCheck: true
    });
    expect(r.skepticCalls).toHaveLength(0);
    expect(r.verification).toMatchObject({ status: "abstained", capability: "effectful_work" });
  });

  it("abstains on a claim in a language the English detector cannot read", async () => {
    const r = await runFollowUp({
      answer: "He cambiado su vuelo al día 5.",
      history: CONFIRMATION_HISTORY,
      phantomCheck: true
    });
    expect(r.skepticCalls).toHaveLength(0);
    expect(r.verification).toMatchObject({ status: "abstained", capability: "effectful_work" });
  });

  it("with the option off, behaviour is byte-identical to the option unset", async () => {
    const unset = await runFollowUp({ answer: PHANTOM_CLAIM, history: CONFIRMATION_HISTORY });
    const off = await runFollowUp({ answer: PHANTOM_CLAIM, history: CONFIRMATION_HISTORY, phantomCheck: false });
    expect(unset.skepticCalls).toHaveLength(0);
    expect(unset.verification).toMatchObject({ status: "abstained", capability: "effectful_work" });
    expect(JSON.stringify(off.calls)).toBe(JSON.stringify(unset.calls));
    expect(JSON.stringify(off.verification)).toBe(JSON.stringify(unset.verification));
    expect(off.out.output).toBe(unset.out.output);
  });
});
