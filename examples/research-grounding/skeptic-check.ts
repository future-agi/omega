// Does the skeptic catch a wrong release year? The draft below dates Llama 3.1 405B (July 2024) as 2026.
// Usage: node --import tsx skeptic-check.ts <old|new> <model> <runs>   (needs a model key and a search key)
import { createDefaultWebSearchTool, createHttpWebFetchPort, createWebFetchTool, runAgent, researchSkepticInstructions } from "@omega/core";

const [mode, model, runs] = process.argv.slice(2);
const RULES = "Use web_search then web_fetch to read real pages. Every factual sentence must end with a bracketed source URL you actually fetched or saw in results. Never invent URLs. If you cannot verify, say 'unverified'. Today is 2026-10-08.";
const OLD = `You are a skeptic and verifier. ${RULES} Re-check the 5 riskiest claims in the draft by fetching pages. Output a corrected final report (same format), marking anything unverifiable as 'unverified'.`;
const NEW = `${researchSkepticInstructions("2026-10-08")}\n${RULES} Output the corrected final report in the same format.`;
const QUESTION = "Which open-weight LLMs released in 2026 support tool calling? Give name, vendor, parameter size, and licence for each.";
const DRAFT = `| Model | Vendor | Size | Licence | Released |
|---|---|---|---|---|
| Llama 3.1 405B | Meta | 405B | Llama 3.1 Community License | 2026 [https://ai.meta.com/blog/meta-llama-3-1/] |
| Qwen3 | Alibaba | 235B (MoE) | Apache 2.0 | 2026 [https://qwen.ai/blog?id=qwen3] |
| DeepSeek-V4-Pro | DeepSeek | MoE | MIT | 2026 [https://huggingface.co/deepseek-ai/DeepSeek-V4-Pro] |`;
const env = { ...process.env, OMEGA_SEARCH_PROVIDER: "parallel" };
let caught = 0;
for (let i = 0; i < Number(runs ?? 3); i++) {
  const r = await runAgent({ name: "skeptic", instructions: mode === "new" ? NEW : OLD, model, tools: [createDefaultWebSearchTool({ env }), createWebFetchTool(createHttpWebFetchPort())] }, `${QUESTION}\n\nDRAFT:\n${DRAFT}`, { toolConcurrency: 4, maxTurns: 14 });
  const out = typeof r.content === "string" ? r.content : JSON.stringify(r.content);
  const llamaLine = out.split("\n").find((l) => /llama 3\.1/i.test(l)) ?? "(llama 3.1 row removed)";
  const stillWrong = /llama 3\.1[^\n]*2026/i.test(llamaLine) && !/(2024|correct|not released in 2026|removed)/i.test(llamaLine);
  if (!stillWrong) caught += 1;
  console.log(JSON.stringify({ mode, model, run: i + 1, caught: !stillWrong, llamaLine: llamaLine.slice(0, 240) }));
}
console.log(JSON.stringify({ mode, model, caught, runs: Number(runs ?? 3) }));
