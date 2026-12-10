// Re-judge a stored run (report + fetch ledger written by run.ts) without new research calls.
// usage: JUDGE_MODEL=openai:gpt-4.1-mini node --import tsx remeasure.ts <run-dir> <qid>
import { readFileSync } from "node:fs";
import { createFetchLedger, createModelSupportJudge, createProviderFromModel, groundCitations } from "@omega/core";

const [dir, qid] = process.argv.slice(2);
const ledger = createFetchLedger();
for (const [url, text] of Object.entries(JSON.parse(readFileSync(`${dir}/${qid}-ledger.json`, "utf8")) as Record<string, string>)) ledger.record(url, text);
const report = readFileSync(`${dir}/${qid}-report.md`, "utf8");
const judge = createModelSupportJudge(createProviderFromModel(process.env.JUDGE_MODEL ?? "openai:gpt-4.1-mini"));
const before = await groundCitations(report, ledger, { onUnfetched: "keep", judge, maxJudgeCalls: 80 });
const after = await groundCitations(report, ledger, { onUnfetched: "drop", judge, maxJudgeCalls: 80 });
const pick = (r: typeof before) => ({ citations: r.summary.citations, unfetched: r.summary.unfetchedCitations, supported: r.summary.supported, partial: r.summary.partial, unsupported: r.summary.unsupported, supportRate: r.summary.supportRate, looseSupportRate: r.summary.looseSupportRate });
console.log(JSON.stringify({ dir, before: pick(before), afterDrop: { ...pick(after), keptFetched: after.summary.citations - after.summary.unfetchedCitations } }));
