import { mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { describe, expect, it, vi } from "vitest";
import type { ModelRequest } from "../types.js";
import { withCallBudget } from "./call-budget.js";
import { scriptedModel } from "./scripted-model.js";

const AT = "2026-01-01T00:00:00.000Z";
const usage = { inputTokens: 2, outputTokens: 3, totalTokens: 5 };
const request: ModelRequest = {
  agent: { id: "fixture-agent", name: "Fixture", instructions: "", model: "fixture-model" },
  messages: [{ role: "user", content: "Synthetic request" }], tools: [], modalities: ["text"]
};
function standalone(text: string): boolean {
  try {
    const value: unknown = JSON.parse(text);
    return typeof value === "object" && value !== null && "calls" in value && value.calls === 1;
  } catch { return false; }
}

describe("call budget spend-log boundary", () => {
  for (const stream of [false, true]) {
    for (const shape of ["torn", "complete-unterminated", "clean", "empty"]) {
      it(`B01 ${stream ? "stream" : "generate"} ${shape} logging keeps the baseline bytes`, async () => {
        const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-budget-"));
        const file = join(dir, "spend.jsonl");
        const prefix = shape === "torn" ? '{"interrupted":' : shape === "complete-unterminated" ? '{"prior":true}' : shape === "clean" ? '{"prior":true}\n' : "";
        vi.useFakeTimers({ toFake: ["Date"] });
        vi.setSystemTime(new Date(AT));
        try {
          await writeFile(file, prefix);
          const provider = scriptedModel({ id: "fixture-model", stream, turns: [{ content: "Synthetic reply", usage }] });
          const budgeted = withCallBudget(provider, { maxCalls: 1, label: "fixture-run", spendLog: file, stream });
          if (stream) {
            if (budgeted.stream === undefined) throw new Error("The fixture requires a stream.");
            for await (const event of budgeted.stream(request)) void event;
          } else {
            const response = await budgeted.generate(request);
            expect(response.content === "Synthetic reply", "successful logging preserves the provider response").toBe(true);
          }
          const expected = JSON.stringify({ at: AT, label: "fixture-run", model: "fixture-model", calls: 1, usage }) + "\n";
          const separator = prefix !== "" && !prefix.endsWith("\n") ? "\n" : "";
          const bytes = await readFile(file, "utf8");
          expect(bytes === prefix + separator + expected, "clean spend-log bytes are identical to the previous serialization").toBe(true);
          expect(standalone(bytes.split("\n").slice(-2)[0] ?? ""), "a fresh read can parse the new usage row independently").toBe(true);
          expect(budgeted.calls === 1 && budgeted.usage.totalTokens === 5, "the call count and token accounting are unchanged").toBe(true);
        } finally { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); }
      });
    }
  }

  it("B02 provider errors retain their identity and independently readable spend entries", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-budget-provider-error-"));
    const file = join(dir, "spend.jsonl");
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.setSystemTime(new Date(AT));
    try {
      await writeFile(file, '{"interrupted":');
      const original = new Error("Synthetic provider failure.");
      const provider = scriptedModel({ id: "fixture-model", turns: [original] });
      const budgeted = withCallBudget(provider, { label: "fixture-run", spendLog: file });
      const unchanged = await budgeted.generate(request).then(() => false, (error: unknown) => error === original);
      expect(unchanged, "logging must not replace the provider error").toBe(true);
      const expected = JSON.stringify({ at: AT, label: "fixture-run", model: "fixture-model", calls: 1, usage: null, error: original.message }) + "\n";
      const bytes = await readFile(file, "utf8");
      expect(bytes === '{"interrupted":\n' + expected, "the error row preserves the original wire layout after separation").toBe(true);
      expect(standalone(bytes.split("\n").slice(-2)[0] ?? ""), "the error row parses without the earlier fragment").toBe(true);
    } finally { vi.useRealTimers(); await rm(dir, { recursive: true, force: true }); }
  });

  it("B03 a broken log never masks a provider result or its own error", async () => {
    const dir = await mkdtemp(join(tmpdir(), "omega-jsonl-budget-log-error-"));
    const file = join(dir, "spend.jsonl");
    // Silence the existing warning; the filesystem fault itself is a real directory target.
    const warning = vi.spyOn(process.stderr, "write").mockImplementation(() => true);
    try {
      await mkdir(file);
      const original = new Error("Synthetic provider failure.");
      const provider = scriptedModel({ turns: [{ content: "Synthetic reply", usage }, original] });
      const budgeted = withCallBudget(provider, { maxCalls: 2, label: "fixture-run", spendLog: file });
      const response = await budgeted.generate(request);
      expect(response.content === "Synthetic reply", "a failed log append does not discard a billed response").toBe(true);
      expect(await budgeted.generate(request).then(() => false, (error: unknown) => error === original), "a failed log append does not mask the provider error").toBe(true);
      expect(warning.mock.calls.length === 2, "both failed log attempts reach the existing warning path").toBe(true);
    } finally { warning.mockRestore(); await rm(dir, { recursive: true, force: true }); }
  });
});
