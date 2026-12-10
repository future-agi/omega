import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import path from "node:path";
import { InMemoryDurableRunStore, InMemoryMemoryStore, RuntimeContextManager, type ModelProvider, type ModelRequest } from "@omega/core";
import { expect, it, onTestFinished, vi } from "vitest";
import { chatCommand } from "../chat-command.js";
import { captureOutput, scriptedLines } from "./organism-acceptance-fixtures/io.js";

it.each(["fits", "oversize"] as const)("automatic summary handles the complete selected prefix: %s", async (sizing) => {
  const workspace = mkdtempSync(path.join(tmpdir(), "omega-complete-prefix-"));
  onTestFinished(() => rmSync(workspace, { recursive: true, force: true }));
  vi.stubEnv("OMEGA_HOME", workspace);
  onTestFinished(() => { vi.unstubAllEnvs(); });
  // A regular turn can have a structurally fitted view. Reproduce that policy with a
  // real small-window manager on the summary turn, without perturbing preceding turns.
  const assemble = RuntimeContextManager.prototype.assemble;
  const limited = new RuntimeContextManager({ thresholds: { compactAtTokenFraction: 0.8, consolidateAtEpisodicPressure: 10, stuckRepeatCount: 3, stallTurns: 8, maxFreshStarts: 1 }, windowMax: 1_000, keepRecent: 1 });
  const fit = vi.spyOn(RuntimeContextManager.prototype, "assemble").mockImplementation(function (this: RuntimeContextManager, input) {
    return assemble.call(input.anchor.goal.startsWith("Summarize the conversation") ? limited : this, input);
  });
  onTestFinished(() => fit.mockRestore());
  const archived = Array.from({ length: 4 }, (_, i) => `archive ${i}\n${"cobalt ".repeat(1000)}\nunique rivet setting ${i}`);
  const seen: ModelRequest[] = [];
  let window = 64_000;
  const provider: ModelProvider = {
    id: "fixture-complete-prefix", supports: ["text"],
    limits: { inputTokens: { get value() { return window; }, source: "catalog" } },
    async generate(request) {
      const last = request.messages.filter(m => m.role === "user").at(-1)?.content;
      if (typeof last === "string" && last.startsWith("Summarize the conversation")) {
        seen.push(request);
        return { content: "summary", usage: { inputTokens: 71, outputTokens: 3 } };
      }
      const idx = ["one", "two", "three", "four"].indexOf(String(last));
      if (last === "pressure" && sizing === "oversize") window = 2_000;
      return { content: archived[idx] ?? "ok", usage: { inputTokens: last === "pressure" ? 60_000 : 32, outputTokens: 2 } };
    }
  };
  const out = captureOutput();
  await chatCommand(["--json", "--no-tui", "--model", provider.id, "--session", "prefix-proof"], {
    stdout: out.stdout, provider, workspace, env: { OMEGA_HOME: workspace }, isTty: false,
    memory: new InMemoryMemoryStore(), sessionStore: new InMemoryDurableRunStore(),
    stdin: scriptedLines(["one", "two", "three", "four", "recent", "pressure", "/exit"])
  });
  const receipt = out.text().split("\n").filter(line => line.startsWith('{"compact":')).map(line => JSON.parse(line).compact).at(-1);
  if (sizing === "oversize") {
    expect(seen).toHaveLength(0);
    expect(receipt).toMatchObject({ status: "refused", safety: { writesTranscript: false, modelSummaryCall: false } });
    expect(receipt.summaryUsage).toBeUndefined();
  } else {
    expect(seen).toHaveLength(1);
    const view = seen[0]!.messages.filter(m => m.role === "user" || m.role === "assistant").map(m => String(m.content)).join("\n");
    for (const message of archived) expect(view.includes(message)).toBe(true);
    expect(seen[0]!.tools).toEqual([]);
    expect(receipt).toMatchObject({ status: "compacted", summaryUsage: { inputTokens: 71, outputTokens: 3 } });
  }
}, 30_000);
