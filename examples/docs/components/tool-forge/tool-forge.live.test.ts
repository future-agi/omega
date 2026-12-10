// The tool-forge page, live: the smallest example on a real model. The agent has no tools, calls
// forge_tool, the same model writes the tool, the forge checks and adopts it, and the agent calls it.
//
//   OMEGA_DOCS_LIVE=1 OMEGA_VERTEX_CREDS=/abs/path/key.json \
//     node --import tsx --test examples/docs/components/tool-forge/tool-forge.live.test.ts
import assert from "node:assert/strict";
import { test } from "node:test";
import { RuntimeToolForge, createIterativeCodegenFromProvider, runAgent } from "@omega/core";
import { liveLog, liveModel, liveText } from "../../_shared/live-model.ts";

const live = liveModel({ reasoningEffort: "low" });

test("a real model forges a tool, the forge adopts it, and the agent calls it", { skip: live.skip }, async () => {
  const forge = new RuntimeToolForge({
    codegen: createIterativeCodegenFromProvider(live.provider!, {
      id: "tool-writer",
      name: "Tool writer",
      instructions: "Tool writer.",
      model: live.id!
    })
  });
  // Log each forge's round-by-round provenance (failed self-tests and the validator's reason), so a
  // refusal can be told apart: a repeat of the floating-point equality problem, or ordinary model variance.
  const forgeOnce = forge.forge.bind(forge);
  forge.forge = async (input) => {
    const out = await forgeOnce(input);
    const loop = out.result as { abandonedReason?: string; rounds?: { round: number; code: string; failedTests: string[]; sandboxResult: { ok: boolean; reason?: string } }[] };
    liveLog(`forge "${input.capability}": adopted=${out.adopted}${loop?.abandonedReason ? ` (${loop.abandonedReason})` : ""}`);
    for (const r of loop?.rounds ?? []) {
      liveLog(`  round ${r.round}: ${r.sandboxResult.ok ? "self-tests passed" : `failed [${r.failedTests.join(", ")}] ${r.sandboxResult.reason ?? ""}`}`);
    }
    const refused = loop?.rounds?.find((r) => !r.sandboxResult.ok);
    if (!out.adopted && refused) liveLog(`  refused code: ${refused.code.replace(/\s+/g, " ").slice(0, 1200)}`);
    return out;
  };
  const result = await runAgent(
    {
      name: "Latency analyst",
      instructions: "Answer with numbers you computed. If no tool computes them, call forge_tool.",
      model: live.id!,
      tools: []
    },
    "Latency samples in ms: 120, 95, 310, 101, 99, 250, 102, 97, 400, 110. What is the p95, by linear interpolation between closest ranks?",
    { providers: [live.provider!], toolForgeEngine: forge }
  );
  const adopted = forge.registeredTools().map((t) => t.name);
  liveLog(`model: ${live.label}`);
  for (const call of result.toolResults) liveLog(`called ${call.name}: ok=${call.ok} ${JSON.stringify(call.content).slice(0, 160)}`);
  liveLog(`adopted tools: ${adopted.join(", ")}`);
  liveLog(`answer: ${liveText(result.content)}`);
  assert.ok(result.toolResults.some((call) => call.name === "forge_tool" && call.ok), "forge_tool ran");
  assert.ok(adopted.length >= 1, "the forge adopted a tool");
  assert.ok(result.toolResults.some((call) => adopted.includes(call.name) && call.ok), "the agent called the forged tool");
  // Linear interpolation between closest ranks gives 359.5 for these samples: the forged tool must
  // have computed it, and the answer must say it.
  const numbers = (value: unknown): number[] =>
    typeof value === "number" ? [value]
      : Array.isArray(value) ? value.flatMap(numbers)
        : value !== null && typeof value === "object" ? Object.values(value).flatMap(numbers)
          : typeof value === "string" && /^-?\d+(?:\.\d+)?$/.test(value.trim()) ? [Number(value)] : [];
  const computed = result.toolResults.filter((call) => adopted.includes(call.name) && call.ok).flatMap((call) => numbers(call.content));
  assert.ok(computed.some((value) => Math.abs(value - 359.5) < 1e-6), `the forged tool computed 359.5 (got ${computed.join(", ")})`);
  assert.match(liveText(result.content), /359\.5/);
});
