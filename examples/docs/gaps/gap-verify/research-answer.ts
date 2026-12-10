// How-to "Verify before you answer": a research agent must show two independent sources. An
// evidence ledger records which pages each tool call really opened; a repetition tracker turns a
// repeated search into a notice the model reads; a completion check refuses an answer that rests on
// one origin; and a gate grades the final answer against a reference the agent's tools cannot read.
import { mkdtempSync, readFileSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  OMEGA_ADVERSARIAL_VERIFY_PROTOCOL,
  OmegaRuntime,
  ProviderRegistry,
  ToolRegistry,
  assertReferenceIsolated,
  createEvidenceLedger,
  createProviderFromModel,
  createToolRepetitionTracker,
  heldOutGate,
  normalizedExactMatchScorer,
  sourceDiversityGate,
  sourceDiversityRevisionInstruction,
  tool,
  type AdversarialVerifier,
  type RunOutput,
  type RuntimeToolResultHandler
} from "@omega/core";

export const QUESTION =
  "What is the maximum payload of the Aster X2 drone in kg? Reply with the number.";
export const PAGES: Record<string, { title: string; text: string }> = {
  "https://aster.example/x2": {
    title: "Aster X2 spec sheet",
    text: "The Aster X2 carries a maximum payload of 2.4 kg and flies for 38 minutes."
  },
  "https://dronereview.example/aster-x2": {
    title: "Aster X2 review",
    text: "In our lift test the Aster X2 held its rated 2.4 kg payload for the full flight."
  }
};

/** The research tools: search and open pages of a local mirror of two sites. */
export function researchTools(mirror: string) {
  for (const [url, page] of Object.entries(PAGES)) {
    writeFileSync(join(mirror, encodeURIComponent(url)), JSON.stringify(page));
  }
  const webSearch = tool({
    name: "web_search",
    description: "Search the web. Returns candidate pages.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true },
    execute: () =>
      ({ results: Object.entries(PAGES).map(([url, page]) => ({ url, title: page.title })) })
  });
  const webFetch = tool({
    name: "web_fetch",
    description: "Open one page and return its text.",
    inputSchema: { url: "string" },
    annotations: { readOnly: true },
    execute: ({ url }: { url: string }) =>
      ({ url, ...JSON.parse(readFileSync(join(mirror, encodeURIComponent(url)), "utf8")) })
  });
  return { webSearch, webFetch };
}

export async function main(model = process.env.OMEGA_LIVE_MODEL ?? "openai:gpt-4o-mini") {
  const mirror = mkdtempSync(join(tmpdir(), "mirror-"));
  const log: string[] = [];
  const ledger = createEvidenceLedger();
  const tracker = createToolRepetitionTracker();
  const onToolResult: RuntimeToolResultHandler = (result, { call }) => {
    ledger.noteToolCall({ id: call.id, name: call.name, args: call.arguments }); // (1)
    const { id, name, ok, content } = result;
    ledger.noteToolResult({ id, name, ok, content });
    log.push(`tool:     ${call.name} ${JSON.stringify(call.arguments)}`);
    const decision = tracker.record({ call, result }); // (2)
    const notices = decision.notices.map((notice) => {
      log.push(`guard:    ${notice.kind}`);
      const content = `[tool convergence guard] ${notice.modelInstruction}`;
      return { role: "user" as const, content };
    });
    if (decision.action === "finalize") return { action: "finalize", messages: notices }; // (3)
    return notices;
  };

  const twoSources: AdversarialVerifier = {
    verify: async ({ claimedSolution }) => {
      const gate = sourceDiversityGate(ledger, claimedSolution); // (1)
      log.push(`check:    answer ${claimedSolution} rests on ${gate.origins.join(", ")}`);
      const protocol = OMEGA_ADVERSARIAL_VERIFY_PROTOCOL;
      if (!gate.singleSource) return { protocol, verdict: "likely_correct", accept: true };
      const refutation = sourceDiversityRevisionInstruction(gate);
      return { protocol, verdict: "likely_wrong", accept: false, refutation };
    }
  };

  const provider = createProviderFromModel(model);
  const { webSearch, webFetch } = researchTools(mirror);
  const runtime = new OmegaRuntime({
    providers: new ProviderRegistry().register(provider),
    tools: new ToolRegistry({ validateInput: true }).register(webSearch).register(webFetch),
    adversarialVerify: { verifier: twoSources, maxRetries: 2 } // (1)
  });
  const researcher = {
    id: "researcher",
    name: "Researcher",
    instructions: "Answer from pages you open with web_fetch. Search first.",
    model: provider.id,
    tools: ["web_search", "web_fetch"]
  };
  const result = await runtime.run(researcher, { input: QUESTION }, { onToolResult });

  const goldPath = join(mkdtempSync(join(tmpdir(), "grader-")), "gold.txt");
  writeFileSync(goldPath, "2.4");
  assertReferenceIsolated(goldPath, mirror); // (1)
  const graded = await heldOutGate<RunOutput>({ // (2)
    outputOf: (run) => String(run.content),
    source: () => ({ kind: "answer", gold: readFileSync(goldPath, "utf8") }),
    scorer: normalizedExactMatchScorer()
  })(result);
  const receipt = result.metadata?.adversarialVerification as { status: string } | undefined;
  log.push(`answer:   ${String(result.content)} (completion check: ${receipt?.status})`);
  log.push(`held-out: proven ${graded.proven}, ${graded.evidence}`);
  for (const line of log) console.log(line);
  return { result, graded, log, ledger: ledger.snapshot() };
}

if (process.argv[1] === import.meta.filename) await main();
