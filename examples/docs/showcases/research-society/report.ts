// The report. A writer drafts it from the verified findings only, numbered so every sentence can
// cite them. A check then refuses a sentence that cites nothing, cites a finding that does not
// exist, or states a number none of its findings has; a refused draft goes back with the reasons.
// The source list comes from the findings, never from the writer's text.
import { runAgent, type ModelProvider } from "@omega/core";
import type { VerifiedClaim } from "./claims.ts";
import { SOURCES } from "./sources.ts";

export const WRITER_INSTRUCTIONS =
  "You write a short research report that answers the question from the numbered findings, " +
  "and from nothing else. End every sentence with the numbers of the findings it rests on, " +
  "like [1] or [2][3], before its full stop. Use no number the findings do not state.";

const numbersIn = (text: string) => text.match(/\d+(?:\.\d+)?/g) ?? [];

/** Every problem with a draft; none means every sentence rests on the findings it cites. */
export function checkReport(draft: string, findings: readonly VerifiedClaim[]): string[] {
  const problems: string[] = [];
  for (const sentence of draft.split(/(?<=\.)\s+/).filter((s) => s.trim() !== "")) {
    const cited = [...sentence.matchAll(/\[(\d+)\]/g)].map((match) => Number(match[1]));
    const said = sentence.replace(/\[\d+\]/g, "");
    if (cited.length === 0) { // (1)
      problems.push(`"${said.trim()}" cites no finding.`);
      continue;
    }
    const sources = cited.map((n) => findings[n - 1]);
    if (sources.some((finding) => finding === undefined)) {
      problems.push(`"${said.trim()}" cites a finding that does not exist.`);
      continue;
    }
    const known = new Set(sources.flatMap((f) => numbersIn(`${f!.claim} ${f!.quote}`)));
    for (const n of numbersIn(said).filter((n) => !known.has(n))) { // (2)
      problems.push(`"${said.trim()}" says ${n}, which none of its findings says.`);
    }
  }
  return problems;
}

export interface Report {
  readonly text: string;
  readonly accepted: boolean;
  readonly drafts: readonly { readonly problems: readonly string[] }[];
  readonly sources: readonly string[];
}

export async function writeReport(
  provider: ModelProvider,
  question: string,
  findings: readonly VerifiedClaim[],
  relations: readonly string[]
): Promise<Report> {
  const writer = {
    name: "Writer",
    instructions: WRITER_INSTRUCTIONS,
    model: provider.id
  };
  const numbered = findings.map((f, i) => `[${i + 1}] ${f.claim} (${publisherOf(f.url)})`);
  const brief = [
    `Question: ${question}`,
    "Findings:",
    ...numbered,
    "Relations in the findings:", // (1)
    ...relations.map((edge) => `- ${edge}`)
  ].join("\n");

  const drafts: { problems: string[] }[] = [];
  let text = "";
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const feedback = drafts.at(-1)?.problems;
    const input = feedback === undefined
      ? brief
      : `${brief}\nYour last draft was refused:\n${feedback.map((p) => `- ${p}`).join("\n")}`;
    const run = await runAgent(writer, input, { providers: [provider], maxTurns: 1 });
    text = String(run.content).trim();
    const problems = checkReport(text, findings);
    drafts.push({ problems });
    if (problems.length === 0) break;
  }
  const accepted = drafts.at(-1)?.problems.length === 0;
  const sources = findings.map((f, i) => `[${i + 1}] ${citation(f.url)}`); // (2)
  return { text, accepted, drafts, sources };
}

const pageAt = (url: string) => SOURCES.find((source) => source.url === url);
const publisherOf = (url: string) => pageAt(url)?.publisher ?? url;
const citation = (url: string) => `${publisherOf(url)}, "${pageAt(url)?.title ?? url}", ${url}`;
