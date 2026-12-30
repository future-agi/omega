// Challenge 2 of "Share your agent, team or skill": the check also refuses a string left in English.
// The scripted model's first German draft leaves the greeting untranslated, so the run shows the new
// rule refusing it and the retry passing.
//   node --import tsx examples/docs/tutorials/share-your-agent/challenges/02-refuse-english.ts
import type { NodeCertifier } from "@future-agi/omega-core";
import { STRINGS, check, summary, translate } from "../01-team.ts";
import { REPLIES, replyTo, scriptedModel } from "../02-no-key.ts";

/** The strings a draft still has in English, word for word. */
function leftInEnglish(language: string, draft = ""): string[] {
  const lines = draft.split("\n").map((line) => line.trim());
  return Object.entries(STRINGS)
    .filter(([key, english]) => lines.includes(`${key} = ${english}`))
    .map(([key]) => `${language} ${key} is still in English`);
}

// Step 1's check first, then the new rule on the same drafts.
export const checkEnglish: NodeCertifier = async (node) => {
  const certificate = await check(node);
  const language = /^Translate into (\w+)/.exec(node.goal)?.[1];
  const drafts = language
    ? { [language]: String(node.output) }
    : (node.output as Record<string, string>);
  const english = Object.entries(drafts).flatMap(([lang, draft]) => leftInEnglish(lang, draft));
  if (english.length === 0) return certificate;
  const problems = certificate.verdict === "pass" ? english : [certificate.evidence, ...english];
  return { verdict: "fail", evidence: problems.join("; "), certificateKind: "execute" };
};

/** A first German draft that keeps every placeholder but leaves the greeting in English. */
export const FIRST_DE_DRAFT = REPLIES.de!.replace("Willkommen zurück", "Welcome back");
const reply = (ask: string) =>
  ask.startsWith("Translate into de") && !ask.includes("Your last draft was rejected")
    ? FIRST_DE_DRAFT
    : replyTo(ask);

export async function main() {
  const { provider } = scriptedModel(reply);
  const run = await translate(provider, { check: checkEnglish });
  for (const line of summary(run).slice(0, 3)) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) await main();
