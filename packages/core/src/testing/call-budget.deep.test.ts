import { mkdtempSync, readFileSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, describe, expect, it } from "vitest";
import type { ModelRequest } from "../types.js";
import { withCallBudget } from "./call-budget.js";
import { functionModel, scriptedModel } from "./scripted-model.js";

const request = (text = "x"): ModelRequest => ({
  agent: { id: "a", name: "a", instructions: "", model: "m" },
  messages: [{ role: "user", content: text }],
  tools: [],
  modalities: ["text"]
});

const dirs: string[] = [];
afterEach(() => {
  delete process.env.OMEGA_LIVE_SPEND_LOG;
  for (const dir of dirs.splice(0)) rmSync(dir, { recursive: true, force: true });
});
const tempDir = () => {
  const dir = mkdtempSync(join(tmpdir(), "omega-call-budget-deep-"));
  dirs.push(dir);
  return dir;
};

describe("withCallBudget edge cases", () => {
  it("maxCalls 0 refuses the very first call and never reaches the provider", async () => {
    const inner = scriptedModel({ turns: ["a"] });
    const capped = withCallBudget(inner, { maxCalls: 0, label: "zero" });
    await expect(capped.generate(request())).rejects.toThrow('"zero" may make at most 0 model call(s); refusing call 1.');
    expect(inner.calls).toBe(0);
    expect(capped.calls).toBe(0);
  });

  it("counts a failed call against the budget (the vendor may have billed it)", async () => {
    const inner = scriptedModel({ turns: [new Error("503"), "ok"] });
    const capped = withCallBudget(inner, { maxCalls: 1, label: "fail" });
    await expect(capped.generate(request())).rejects.toThrow("503");
    expect(capped.calls).toBe(1);
    await expect(capped.generate(request())).rejects.toThrow(/refusing call 2/);
    expect(inner.calls).toBe(1);
  });

  it("holds the cap under concurrent calls: exactly maxCalls reach the provider", async () => {
    const inner = functionModel({ respond: async () => { await new Promise((r) => setTimeout(r, 5)); return "ok"; } });
    const capped = withCallBudget(inner, { maxCalls: 3, label: "par" });
    const settled = await Promise.allSettled(Array.from({ length: 10 }, () => capped.generate(request())));
    expect(settled.filter((s) => s.status === "fulfilled")).toHaveLength(3);
    expect(settled.filter((s) => s.status === "rejected")).toHaveLength(7);
    expect(inner.calls).toBe(3);
    expect(capped.calls).toBe(3);
  });

  it("sums usage across calls and treats missing usage fields as zero", async () => {
    const capped = withCallBudget(
      scriptedModel({ turns: [{ content: "a", usage: { inputTokens: 3, outputTokens: 2, totalTokens: 5 } }, "b", { content: "c", usage: { inputTokens: 1 } as never }] }),
      { maxCalls: 3, label: "sum" }
    );
    for (let i = 0; i < 3; i += 1) await capped.generate(request());
    // The third call omits totalTokens: the wrapper counts input + output (1), so 5 + 1 (base fix, not zero).
    expect(capped.usage).toEqual({ inputTokens: 4, outputTokens: 2, totalTokens: 6 });
    const snapshot = capped.usage as { inputTokens: number };
    snapshot.inputTokens = 999;
    expect(capped.usage.inputTokens).toBe(4); // a copy, not the live accumulator
  });

  it("passes the provider's response through untouched", async () => {
    const reply = { content: "x", toolCalls: [{ id: "t", name: "n", arguments: { a: 1 } }] };
    expect(await withCallBudget(scriptedModel({ turns: [reply] }), { label: "p" }).generate(request())).toEqual(reply);
  });

  it("appends to an existing spend log instead of truncating it", async () => {
    const file = join(tempDir(), "s.jsonl");
    await withCallBudget(scriptedModel({ turns: ["a"] }), { label: "one", spendLog: file }).generate(request());
    await withCallBudget(scriptedModel({ turns: ["a"] }), { label: "two", spendLog: file }).generate(request());
    expect(readFileSync(file, "utf8").trim().split("\n").map((l) => (JSON.parse(l) as { label: string }).label)).toEqual(["one", "two"]);
  });

  it("an unwritable spend log must not throw away a response the vendor already billed", async () => {
    const bad = join(tempDir(), "no-such-dir", "s.jsonl");
    const capped = withCallBudget(scriptedModel({ turns: ["billed"] }), { label: "bad", spendLog: bad });
    await expect(capped.generate(request())).resolves.toEqual({ content: "billed" });
    expect(capped.calls).toBe(1);
  });

  it("an unwritable spend log must not replace the provider's error on a failed call", async () => {
    const bad = join(tempDir(), "no-such-dir", "s.jsonl");
    const capped = withCallBudget(scriptedModel({ turns: [new Error("vendor 429")] }), { label: "bad", spendLog: bad });
    await expect(capped.generate(request())).rejects.toThrow("vendor 429");
  });
});
