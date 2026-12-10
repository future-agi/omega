import { describe, expect, it } from "vitest";
import { EchoModelProvider, runModelProviderSmokeProof, type ModelProvider } from "@omega/core";
import { modelCommand, type ModelCommandIo } from "./model-command.js";
import {
  MODEL_SMOKE_EXIT_NOT_PASSED,
  MODEL_SMOKE_EXIT_OK,
  modelSmokeExitCodeHelp,
  modelSmokeExitVerdict
} from "./model-smoke-exit-code.js";

function capture(): { io: ModelCommandIo; text: () => string } {
  const buf: string[] = [];
  return {
    io: { stdout: { write: (v: string) => void buf.push(v) }, env: {} },
    text: () => buf.join("")
  };
}

/** A provider that answers but ignores the challenge — the shape a real broken route has. */
const disobedientProvider: ModelProvider = {
  id: "disobedient",
  supports: ["text"],
  async generate() {
    return { content: "I would rather not." };
  }
};

describe("built-in echo provider satisfies its own default smoke (OMEGA-QA-023)", () => {
  it("the echo provider declares its documented response envelope", () => {
    const echo = new EchoModelProvider();
    expect(echo.smokeContract?.description).toContain("Echo: ");
    expect(echo.smokeContract?.expectedResponse({ prompt: "p", expectedText: "x" })).toBe("Echo: p");
  });

  it("the default challenge PASSES for echo, and the receipt records why", async () => {
    const result = await runModelProviderSmokeProof({ provider: new EchoModelProvider(), providerKind: "echo" });
    expect(result.status).toBe("passed");
    expect(result.challengePassed).toBe(true);
    const check = result.receipt.checks.find((entry) => entry.id === "model_provider_challenge_binding");
    expect(check?.status).toBe("passed");
    // The pass is never silent: the receipt names the contract that decided it.
    expect(JSON.stringify(check)).toContain("declared smoke contract");
  });

  it("a provider WITHOUT a contract is still judged by exact match and does not pass", async () => {
    const result = await runModelProviderSmokeProof({ provider: disobedientProvider, providerKind: "custom" });
    expect(result.challengePassed).toBe(false);
    expect(result.status).not.toBe("passed");
  });

  it("`omega model smoke echo` exits 0", async () => {
    const out = capture();
    expect(await modelCommand(["smoke", "echo"], out.io)).toBe(0);
    expect(out.text()).toContain("model provider smoke: passed");
    expect(out.text()).toContain("passed");
  });

  it("a warning receipt exits NON-ZERO — the verdict, not just the JSON, reports the truth", () => {
    const verdict = modelSmokeExitVerdict({
      status: "warning",
      providerId: "some-route",
      allowWarning: false,
      allowFailed: false
    });
    expect(verdict.code).toBe(MODEL_SMOKE_EXIT_NOT_PASSED);
    expect(verdict.code).not.toBe(0);
    expect(verdict.reason).toContain("did not pass");
  });

  it("a failed receipt is non-zero too, and either allow-flag opts back out", () => {
    expect(
      modelSmokeExitVerdict({ status: "failed", providerId: "r", allowWarning: false, allowFailed: false }).code
    ).toBe(MODEL_SMOKE_EXIT_NOT_PASSED);
    expect(
      modelSmokeExitVerdict({ status: "warning", providerId: "r", allowWarning: true, allowFailed: false }).code
    ).toBe(MODEL_SMOKE_EXIT_OK);
    expect(
      modelSmokeExitVerdict({ status: "failed", providerId: "r", allowWarning: false, allowFailed: true }).code
    ).toBe(MODEL_SMOKE_EXIT_OK);
  });

  it("only a passed receipt exits 0 on its own", () => {
    expect(
      modelSmokeExitVerdict({ status: "passed", providerId: "r", allowWarning: false, allowFailed: false }).code
    ).toBe(MODEL_SMOKE_EXIT_OK);
  });

  it("the documented exit-code table lists both codes", () => {
    const help = modelSmokeExitCodeHelp().join("\n");
    expect(help).toContain(`  ${MODEL_SMOKE_EXIT_OK}  `);
    expect(help).toContain(`  ${MODEL_SMOKE_EXIT_NOT_PASSED}  `);
  });
});
