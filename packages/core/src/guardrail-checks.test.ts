import { describe, expect, it } from "vitest";
import { GuardrailCheckRegistry, patternCheck, piiCheck, secretsCheck, type AgentSpec, type GuardrailCheckContext, type RuntimeContext } from "./index.js";
import { runGuardrailStage } from "./guardrails.js";

/** The built-in guardrail checks and the stage runner: block, redact, warn-only severity, stage filtering, ordering. */
const agent = (guardrails: AgentSpec["guardrails"]): AgentSpec => ({ id: "a", name: "A", instructions: "x", model: "m", tools: [], guardrails });
const context: RuntimeContext = { runId: "r", traceId: "t", agent: agent([]) };
const KEY = "sk-proj-" + "a1B2c3D4e5F6g7H8i9J0k1L2";
const ctxFor = (text: string): GuardrailCheckContext => ({ stage: "input", text, guardrail: { id: "g", severity: "block" } as never, agent: agent([]), context });

describe("built-in guardrail checks", () => {
  it("secretsCheck blocks a key, redacts it on request, and passes ordinary text", async () => {
    expect(await secretsCheck()(ctxFor("hello world"))).toEqual({ action: "pass" });
    expect((await secretsCheck()(ctxFor(`my key ${KEY}`))).action).toBe("block");
    const red = await secretsCheck({ action: "redact" })(ctxFor(`my key ${KEY} ok`));
    expect(red.action).toBe("redact");
    expect((red as { text: string }).text).not.toContain(KEY);
    expect((red as { text: string }).text).toMatch(/^my key \[REDACTED:.+\] ok$/);
  });
  it("piiCheck flags an email and a Luhn-valid card, ignores a card-shaped number that fails Luhn, and does not treat a key as PII", async () => {
    expect((await piiCheck()(ctxFor("mail me at jane.doe@example.com"))).action).toBe("block");
    expect((await piiCheck()(ctxFor("card 4111 1111 1111 1111"))).action).toBe("block");
    expect((await piiCheck()(ctxFor("number 4111 1111 1111 1112"))).action).toBe("pass");
    expect((await piiCheck()(ctxFor(`key ${KEY}`))).action).toBe("pass");
    expect((await secretsCheck()(ctxFor("jane.doe@example.com"))).action).toBe("pass");
  });
  it("patternCheck blocks or redacts every match, accepts a string pattern, and is stateless across calls", async () => {
    const block = patternCheck(/forbidden/g);
    for (let i = 0; i < 3; i += 1) expect((await block(ctxFor("a forbidden word"))).action).toBe("block"); // a /g lastIndex leak would alternate
    const red = await patternCheck("secret\\d", { action: "redact", replacement: "X" })(ctxFor("secret1 and secret2"));
    expect(red).toMatchObject({ action: "redact", text: "X and X" });
    expect((await patternCheck("zzz")(ctxFor("nothing"))).action).toBe("pass");
  });
});

describe("runGuardrailStage", () => {
  const reg = (checks: Array<{ id: string; stages?: Array<"input" | "output">; check: never }>) => { return new GuardrailCheckRegistry(checks as never); };
  it("returns undefined when no declared guardrail has a check for the stage", async () => {
    const registry = reg([{ id: "g", stages: ["output"], check: patternCheck("x") as never }]);
    expect(await runGuardrailStage({ registry, agent: agent([{ id: "g", severity: "block" } as never]), stage: "input", content: "x", context })).toBeUndefined();
  });
  it("a block-severity block refuses with the default message; a warn-severity one is only flagged and the text continues", async () => {
    const registry = reg([{ id: "g", check: patternCheck("bad") as never }]);
    const blocked = await runGuardrailStage({ registry, agent: agent([{ id: "g", severity: "block" } as never]), stage: "input", content: "bad text", context });
    expect(blocked?.blocked?.message).toContain('"g" guardrail blocked this request');
    const warned = await runGuardrailStage({ registry, agent: agent([{ id: "g", severity: "warn" } as never]), stage: "output", content: "bad text", context });
    expect(warned?.blocked).toBeUndefined();
    expect(warned?.content).toBe("bad text");
    expect(warned?.outcomes[0]).toMatchObject({ action: "flagged", guardrailId: "g" });
  });
  it("a redaction feeds the next check and the first block stops the stage", async () => {
    const registry = reg([{ id: "r", check: secretsCheck({ action: "redact" }) as never }, { id: "p", check: patternCheck("REDACTED") as never }]);
    const out = await runGuardrailStage({ registry, agent: agent([{ id: "r", severity: "block" } as never, { id: "p", severity: "block" } as never]), stage: "input", content: `k ${KEY}`, context });
    expect(out?.outcomes.map((o) => o.action)).toEqual(["redacted", "blocked"]);
  });
  it("a check that returns no verdict fails the run", async () => {
    const registry = reg([{ id: "g", check: (() => undefined) as never }]);
    await expect(runGuardrailStage({ registry, agent: agent([{ id: "g", severity: "block" } as never]), stage: "input", content: "x", context })).rejects.toThrow(/no verdict/);
  });
});
