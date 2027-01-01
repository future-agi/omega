import { describe, expect, it } from "vitest";
import { renderFailedTurnOutput } from "./turn-output.js";

const REFUSAL =
  'Model provider nvidia failed: 422 {"detail":"input rejected by content safety screening"}';
const MODEL = "qwen/qwen4-35b-a3b";

/** What a failed turn prints. `isTty`: a person reads it. */
function printed(options: {
  readonly message?: string;
  readonly oneShot?: boolean;
  readonly json?: boolean;
  readonly isTty?: boolean;
  readonly provider?: string;
  readonly model?: string;
}) {
  const out: string[] = [],
    err: string[] = [];
  const stream = (into: string[]) => ({
    isTTY: options.isTty === true,
    write: (text: string) => into.push(text) > 0,
  });
  const provider = options.provider ?? "nvidia",
    model = options.model ?? MODEL;
  renderFailedTurnOutput({
    io: {
      stdout: stream(out),
      stderr: stream(err),
      isTty: options.isTty === true,
      color: false,
      ...(options.oneShot ? { oneShot: true } : {}),
    } as never,
    json: options.json === true,
    turn: 1,
    line: "say hi",
    message: options.message ?? REFUSAL,
    asked: { model, provider, env: {} },
    ...(options.oneShot ? { oneShot: { model, backend: provider } as never } : {}),
  });
  // A narrow screen breaks the lines anywhere between two words.
  return { out: out.join("").replace(/\s+/gu, " "), err: err.join("").replace(/\s+/gu, " ") };
}

describe("a message that NVIDIA refuses in its content safety screening", () => {
  it("tells a person that it is often not the text, and names another model", () => {
    const { out } = printed({ isTty: true });
    expect(out).toContain(
      `NVIDIA refused the request for ${MODEL} in its content safety screening.`,
    );
    expect(out).toContain("often not about your text");
    expect(out).toMatch(/type `\/model (?!qwen\/qwen4-35b-a3b`)[^`]+`/u);
  });

  it("tells a script with -p on stderr, and leaves its stdout as it was", () => {
    const { out, err } = printed({ oneShot: true });
    expect(err).toContain("often not about your text");
    expect(err).toMatch(
      /Fix: Try another model: run this command again with `--backend nvidia --model [^`]+`/u,
    );
    expect(out).toContain("✗ The message failed: 422");
    expect(out).toContain("Fix the cause above");
    expect(out).not.toContain("often not about your text");
  });

  it("tells a script with --json on stderr, and leaves its record as it was", () => {
    const { out, err } = printed({ oneShot: true, json: true });
    expect(JSON.parse(out)).toMatchObject({ error: REFUSAL, stopReason: "failed" });
    expect(out).not.toContain("often not about your text");
    expect(err).toMatch(/often not about your text.*--backend nvidia --model/u);
  });

  it("names another model than the one that refused, also for Omega's own default there", () => {
    const usual = /--model ([^`]+)`/u.exec(printed({ oneShot: true }).err)![1]!;
    const other = /--model ([^`]+)`/u.exec(printed({ oneShot: true, model: usual }).err)?.[1];
    expect(other).toBeDefined();
    expect(other).not.toBe(usual);
  });

  it("does not take another failure for it", () => {
    for (const options of [
      { provider: "openai" },
      { message: 'Model provider nvidia failed: 422 {"detail":"unknown field"}' },
      {
        message:
          'Model provider nvidia failed: 500 {"detail":"input rejected by content safety screening"}',
      },
      {
        message:
          'Model provider nvidia failed: 422 {"detail":"bad","input":"input rejected by content safety screening"}',
      },
    ]) {
      const { out, err } = printed({ oneShot: true, ...options });
      expect(out + err).not.toContain("often not about your text");
    }
  });
});
