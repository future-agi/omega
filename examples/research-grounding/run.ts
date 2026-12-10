import { writeFileSync, mkdirSync } from "node:fs";
import {
  createDefaultWebSearchTool, createHttpWebFetchPort, createWebFetchTool,
  createProviderFromModel, runAgent, runSociety, runWideResearch,
  createFetchLedger, recordingWebFetchPort, groundCitations, createModelSupportJudge, researchSkepticInstructions
} from "@omega/core";

const [qid, model, outDir] = process.argv.slice(2);
const QUESTIONS: Record<string, { q: string; provider: string; wide?: string[] }> = {
  q1: { q: "Compare the 6 most used open-source vector databases on licence, hosting options, hybrid search support and 2026 pricing of their managed offering. Give a table.", provider: "brave",
        wide: ["Qdrant", "Milvus", "Weaviate", "Chroma", "pgvector", "Elasticsearch/OpenSearch vector search"] },
  q2: { q: "What changed in the EU AI Act obligations for general-purpose AI (GPAI) models between 2024 and 2026? Include dates, the Code of Practice, and any Digital Omnibus delays.", provider: "tavily" },
  q3: { q: "Which open-weight LLMs released in 2026 support tool calling? Give name, vendor, parameter size, and licence for each.", provider: "parallel" }
};
const cfg = QUESTIONS[qid];
mkdirSync(outDir, { recursive: true });
const env = { ...process.env, OMEGA_SEARCH_PROVIDER: cfg.provider };
const ledger = createFetchLedger();
const pages = recordingWebFetchPort(createHttpWebFetchPort(), ledger);
const judge = process.env.JUDGE_MODEL ? createModelSupportJudge(createProviderFromModel(process.env.JUDGE_MODEL)) : undefined;
const SKEPTIC = process.env.SKEPTIC === "old" ? "old" : "new";
const tools = () => [createDefaultWebSearchTool({ env }), createWebFetchTool(pages)];
let tin = 0, tout = 0, calls = 0;
const log: any[] = [];
const t0 = Date.now();

async function agent(name: string, instructions: string, task: string) {
  const r = await runAgent({ name, instructions, model, tools: tools() }, task, { toolConcurrency: 4, maxTurns: 14 });
  const u: any = r.usage ?? {};
  tin += u.inputTokens ?? u.promptTokens ?? 0; tout += u.outputTokens ?? u.completionTokens ?? 0; calls++;
  for (const c of r.toolResults) {
    const x: any = c.content ?? {};
    log.push({ agent: name, tool: c.name, ok: c.ok, query: x.query, url: x.url, n: x.resultCount, backend: x.backend, err: c.error ?? x.error });
  }
  return typeof r.content === "string" ? r.content : JSON.stringify(r.content);
}
const RULES = "Use web_search then web_fetch to read real pages. Every factual sentence must end with a bracketed source URL you actually fetched or saw in results. Never invent URLs. If you cannot verify, say 'unverified'. Today is 2026-10-08.";

let report = "";
let status = "";
let extra: any = {};
try {
  if (cfg.wide) {
    const sweep = await runWideResearch({
      items: cfg.wide, concurrency: 3, grounding: { ledger, onUnfetched: "flag" },
      worker: (item: string) => agent(`wide-${item}`, `You research one item. ${RULES} Reply in <=120 words: licence, hosting options, hybrid search support, managed-cloud pricing in 2026, each with [URL].`, `${cfg.q}\nYour item: ${item}`)
    });
    extra.wide = { total: sweep.total, succeeded: sweep.succeeded, failed: sweep.failed };
    const facts = sweep.results.map(r => `## ${r.item}\n${r.ok ? r.output : "FAILED: " + r.error}`).join("\n\n");
    const draft = await agent("writer", `You write the final comparison from the facts only. ${RULES} Make a table plus 3 bullets of caveats; keep source URLs inline.`, `${cfg.q}\n\nFACTS:\n${facts}`);
    const critique = await agent("skeptic", SKEPTIC === "new" ? `${researchSkepticInstructions("2026-10-08")}\n${RULES} Output the corrected final report in the same format.` : `You are a skeptic and verifier. ${RULES} Re-check the 5 riskiest claims in the draft by fetching pages. Output a corrected final report (same format), marking anything unverifiable as 'unverified'.`, `${cfg.q}\n\nDRAFT:\n${draft}`);
    report = critique; status = "wide+writer+skeptic";
  } else {
    const res = await runSociety(cfg.q, [
      { id: "ria", name: "Ria", capabilities: "researcher gathers facts from primary web sources and cites them" },
      { id: "raj", name: "Raj", capabilities: "researcher gathers facts from primary web sources and cites them" },
      { id: "sky", name: "Sky", capabilities: "skeptic verifier checks claims against sources and finds errors" }
    ], { societyId: `acc-${qid}` }, {
      roles: [
        { name: "researcher", description: "researcher gathers facts from primary web sources and cites them", required: true },
        { name: "skeptic", description: "skeptic verifier checks claims against sources and finds errors", required: true }
      ],
      decompositionProvider: createProviderFromModel(model),
      workerExecutor: async ({ objective, assignee, context }: any) => {
        const sky = assignee === "sky" || /Sky/i.test(assignee);
        const dep = context?.dependencyText ?? context?.dependencyContext ?? "";
        return agent(`${assignee}`, sky
          ? `${SKEPTIC === "new" ? researchSkepticInstructions("2026-10-08") + "\n" : ""}You are the skeptic/verifier. ${RULES} Check the prior findings by fetching their sources; list wrong or unsupported claims and give a corrected final report with inline [URL] citations.`
          : `You are a researcher. ${RULES} Reply with concise findings with inline [URL] citations.`, `${objective}\n\nPRIOR FINDINGS:\n${dep}`);
      },
      maxPeerRounds: 0,
      termination: { maxWallClockMs: 600_000 }
    });
    status = res.status;
    extra.subtasks = (res.subtaskExecution ?? []).map((s: any) => ({ id: s.subtaskId, who: s.assignee, state: s.state, attempts: s.attempts }));
    report = res.mergedArtifact ?? "";
  }
} catch (e: any) { status = "ERROR " + (e?.message ?? e); }
const before = await groundCitations(report, ledger, { onUnfetched: "keep", ...(judge ? { judge } : {}) });
const after = await groundCitations(report, ledger, { onUnfetched: "drop", ...(judge ? { judge } : {}) });
const kept = after.summary.citations - after.summary.unfetchedCitations;
extra.grounding = { before: before.summary, afterDrop: { ...after.summary, supportRateOfKept: kept === 0 ? 1 : Math.round((after.summary.supported / kept) * 1000) / 1000, citationsKept: kept } };
writeFileSync(`${outDir}/${qid}-report-grounded.md`, after.report);
writeFileSync(`${outDir}/${qid}-ledger.json`, JSON.stringify(Object.fromEntries(ledger.urls().map((u) => [u, ledger.text(u)])), null, 0));
writeFileSync(`${outDir}/${qid}-citations.json`, JSON.stringify(before.citations, null, 1));
const secs = Math.round((Date.now() - t0) / 1000);
writeFileSync(`${outDir}/${qid}-report.md`, report);
writeFileSync(`${outDir}/${qid}-meta.json`, JSON.stringify({ qid, model, provider: cfg.provider, status, secs, modelCalls: calls, tin, tout, extra, toolCalls: log }, null, 1));
console.log(JSON.stringify({ qid, model, status, secs, calls, tin, tout, tools: log.length, searches: log.filter(l => l.tool === "web_search").length, fetches: log.filter(l => l.tool === "web_fetch").length, fetchOk: log.filter(l => l.tool === "web_fetch" && l.ok).length, reportChars: report.length, extra }));
