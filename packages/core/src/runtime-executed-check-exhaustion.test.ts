import { describe, expect, it } from "vitest";
import { OmegaRuntime } from "./runtime.js";
import { ProviderRegistry } from "./models.js";
import { ToolRegistry } from "./tools.js";
import {
  AdversarialVerificationExhaustedError,
  type ExecutedSpecAdversarialVerifyRuntimeOptions,
} from "./adversarial-verify.js";
import { SandboxExecutedVerificationInconclusiveError } from "./types.js";
import type { AgentSpec, ModelProvider, Sandbox, SandboxCommandResult } from "./index.js";

// `exhaustion` of the executed_spec form: the default is the hard gate it always was, and
// `deliver_refuted` returns the answer with what the checks found.

const agent: AgentSpec = {
  id: "a",
  name: "A",
  instructions: "Solve it.",
  model: "stub",
  tools: [],
  sandbox: { mode: "docker", image: "fixture" },
};
const CHECK = "test -s /app/out.txt";
const CONTRACT = {
  deliverables: [],
  statedCheck: { command: CHECK, expected: { kind: "exit_zero" } },
  properties: [],
  requiredMechanisms: [],
  mechanismGroundings: [],
  sizeLimits: [],
  examples: [],
};

async function run(
  options: Omit<ExecutedSpecAdversarialVerifyRuntimeOptions, "mode">,
  extract: () => string,
  isolated = true,
  openCopy: (call: number) => void = () => {},
  removeCopy: () => void = () => {},
  checkPasses: (call: number) => boolean = () => false,
) {
  let answers = 0;
  let copies = 0;
  const provider: ModelProvider = {
    id: "stub",
    supports: ["text"],
    async generate(request) {
      if (JSON.stringify(request.messages).includes("verification-contract extractor"))
        return { content: extract() };
      answers += 1;
      return { content: `answer ${answers}` };
    },
  };
  const failed: SandboxCommandResult = { exitCode: 1, stdout: "", stderr: "", timedOut: false };
  const passed: SandboxCommandResult = { ...failed, exitCode: 0, stdout: "OMEGA_V_OK\n" };
  const sandbox: Sandbox = {
    mode: "docker",
    run: async () => (checkPasses(copies) ? passed : failed),
    readFile: async () => "",
    writeFile: async () => {},
    listFiles: async () => [],
    ...(isolated
      ? {
          beginExecutedVerificationAttempt: async () => {
            openCopy(++copies);
            return { sandbox, workspaceRoot: "/app", dispose: async () => removeCopy() };
          },
        }
      : {}),
  };
  const output = await new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry(),
    sandboxFactory: () => sandbox,
    adversarialVerify: { mode: "executed_spec", ...options },
  })
    .run(agent, {
      input: `Write /app/out.txt. Acceptance check: \`${CHECK}\` must exit 0.`,
      sessionId: "executed-exhaustion",
    })
    .catch((error: unknown) => {
      if (error instanceof AdversarialVerificationExhaustedError) return error;
      throw error;
    });
  return { output, answers };
}

describe("executed_spec exhaustion", () => {
  const down = () => {
    throw new Error("429 Too Many Requests");
  };

  it("deliver_refuted returns the last answer of a failed check as refuted, with what the check found", async () => {
    const { output, answers } = await run(
      { maxRetries: 1, onError: "block", exhaustion: "deliver_refuted" },
      () => JSON.stringify(CONTRACT),
    );
    if (output instanceof Error) throw output;
    expect(answers).toBe(2);
    expect(output.content).toBe("answer 2");
    expect(output.verificationVerdict).toBe("refuted");
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "refuted",
      mode: "executed_spec",
      retries: 1,
      claim: `An independent check could not confirm this: the spec's stated acceptance check did not pass: \`${CHECK}\``,
    });
  });

  it("deliver_refuted returns an answer whose checks could not be written at once, as not verified", async () => {
    const { output, answers } = await run(
      { maxRetries: 3, onError: "block", exhaustion: "deliver_refuted" },
      down,
    );
    if (output instanceof Error) throw output;
    expect(answers).toBe(1);
    expect(output.verificationVerdict).toBe("unverified");
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "abstained",
      mode: "executed_spec",
      capability: "verifier_execution",
    });
  });

  it("a later copy that cannot be made lets isolationUnavailable decide, and does not hide what the check found", async () => {
    const noSecondCopy = (call: number) => {
      if (call > 1)
        throw new SandboxExecutedVerificationInconclusiveError("a dependency is missing");
    };
    const contract = () => JSON.stringify(CONTRACT);
    const options = { maxRetries: 3, exhaustion: "deliver_refuted" } as const;
    const { output, answers } = await run(
      { ...options, isolationUnavailable: "abstain" },
      contract,
      true,
      noSecondCopy,
    );
    if (output instanceof Error) throw output;
    expect(answers).toBe(2);
    expect(output.verificationVerdict).toBe("refuted");
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "refuted",
      retries: 1,
      claim: expect.stringContaining(CHECK),
    });
    expect((await run(options, contract, true, noSecondCopy)).output).toBeInstanceOf(
      AdversarialVerificationExhaustedError,
    );
  });

  it("isolationUnavailable also decides when opening the copy fails with an ordinary error", async () => {
    const contract = () => JSON.stringify(CONTRACT);
    const dockerDown = () => {
      throw new Error("Cannot connect to the Docker daemon");
    };
    const deliver = { maxRetries: 0, exhaustion: "deliver_refuted" } as const;
    for (const options of [
      deliver,
      { ...deliver, isolationUnavailable: "block" },
      { ...deliver, isolationUnavailable: "block", onError: "block" },
    ] as const) {
      const { output } = await run(options, contract, true, dockerDown);
      expect(output, JSON.stringify(options)).toBeInstanceOf(AdversarialVerificationExhaustedError);
      expect((output as Error).message).toContain("attempt staging failed");
    }
    const { output } = await run(
      { ...deliver, isolationUnavailable: "abstain", onError: "block" },
      contract,
      true,
      dockerDown,
    );
    if (output instanceof Error) throw output;
    expect(output.verificationVerdict).toBe("unverified");
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "abstained",
      capability: "isolated_attempt",
    });
    // A container starts with its first command: with Docker down the copy opens, runs nothing and stays.
    const nothingRuns = (options: Parameters<typeof run>[0]) =>
      run(options, contract, true, () => {}, dockerDown, dockerDown);
    const unusable = (await nothingRuns({ ...deliver, isolationUnavailable: "block" })).output;
    expect(unusable).toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect((unusable as Error).message).toContain("execution and cleanup both failed");
    const unchecked = (await nothingRuns({ ...deliver, isolationUnavailable: "abstain" })).output;
    if (unchecked instanceof Error) throw unchecked;
    expect(unchecked.metadata.adversarialVerification).toMatchObject({
      status: "abstained",
      capability: "isolated_attempt",
    });
    // Checks that throw in a copy that opened and was removed could not be run: no question of isolation.
    const threw = (
      await run(
        { ...deliver, isolationUnavailable: "block" },
        contract,
        true,
        () => {},
        () => {},
        dockerDown,
      )
    ).output;
    if (threw instanceof Error) throw threw;
    expect(threw.metadata.adversarialVerification).toMatchObject({
      status: "abstained",
      capability: "verifier_execution",
    });
    // A later copy that does not open is blocked too, although an earlier check failed.
    const laterDown = (call: number) => {
      if (call > 1) dockerDown();
    };
    expect(
      (await run({ ...deliver, maxRetries: 1 }, contract, true, laterDown)).output,
    ).toBeInstanceOf(AdversarialVerificationExhaustedError);
  });

  it("says what a check found also when its copy cannot be removed", async () => {
    const stuck = () => {
      throw new Error("device or resource busy");
    };
    const copy = [true, () => {}, stuck] as const;
    const contract = () => JSON.stringify(CONTRACT);
    const { output, answers } = await run(
      { maxRetries: 1, exhaustion: "deliver_refuted" },
      contract,
      ...copy,
    );
    if (output instanceof Error) throw output;
    expect(answers).toBe(2);
    expect(output.verificationVerdict).toBe("refuted");
    expect(output.metadata.adversarialVerification).toMatchObject({
      status: "refuted",
      retries: 1,
      claim: `An independent check could not confirm this: the spec's stated acceptance check did not pass: \`${CHECK}\``,
    });
    // A missing file is a failed check where the program counts it as one.
    const missing = await run(
      { maxRetries: 0, exhaustion: "deliver_refuted", onError: "block" },
      () => JSON.stringify({ ...CONTRACT, deliverables: ["/app/out.txt"], statedCheck: null }),
      ...copy,
    );
    if (missing.output instanceof Error) throw missing.output;
    expect(missing.output.metadata.adversarialVerification).toMatchObject({
      status: "refuted",
      claim: expect.stringContaining("required deliverable missing or empty: /app/out.txt"),
    });
    // A check that passed in a copy nobody could remove is never reported as passed.
    const passing = await run(
      { maxRetries: 1, exhaustion: "deliver_refuted" },
      contract,
      ...copy,
      () => true,
    );
    if (passing.output instanceof Error) throw passing.output;
    expect(passing.output.verificationVerdict).toBe("unverified");
    // The hard gate fails with the sentence it always had.
    const gate = (await run({ maxRetries: 0 }, contract, ...copy)).output;
    expect(gate).toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect((gate as Error).message).toContain("attempt cleanup failed (fail-closed)");
  });

  it("a check that passes later ends the matter of an earlier one that failed", async () => {
    const { output, answers } = await run(
      { maxRetries: 2, exhaustion: "deliver_refuted" },
      () => JSON.stringify(CONTRACT),
      true,
      () => {},
      () => {},
      (copy) => copy > 1,
    );
    if (output instanceof Error) throw output;
    expect(answers).toBe(2);
    expect(output.verificationVerdict).toBe("verified");
    expect(output.metadata.adversarialVerification).toEqual({
      status: "verified",
      mode: "executed_spec",
    });
  });

  it("fails the run by default, and whenever isolationUnavailable blocks", async () => {
    expect(
      (await run({ maxRetries: 1, onError: "block" }, () => JSON.stringify(CONTRACT))).output,
    ).toBeInstanceOf(AdversarialVerificationExhaustedError);
    expect((await run({ maxRetries: 1, onError: "block" }, down)).output).toBeInstanceOf(
      AdversarialVerificationExhaustedError,
    );
    // No isolated copy at all: the isolation policy decides, not the exhaustion.
    expect(
      (await run({ maxRetries: 0, exhaustion: "deliver_refuted" }, down, false)).output,
    ).toBeInstanceOf(AdversarialVerificationExhaustedError);
  });
});
