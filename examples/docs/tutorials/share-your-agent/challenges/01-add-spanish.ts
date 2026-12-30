// Challenge 1 of "Share your agent, team or skill": translate into Spanish too. The team splits into
// three tasks, the scripted model answers the Spanish one, and the recorder draws three tasks that
// run at the same time. The tutorial's files stay as they are: the split and the check are options.
//   node --import tsx examples/docs/tutorials/share-your-agent/challenges/01-add-spanish.ts
import type { NodeCertifier, NodeDecomposer } from "@future-agi/omega-core";
import { LANGUAGES, check, summary, translate } from "../01-team.ts";
import { replyTo, scriptedModel } from "../02-no-key.ts";
import { CAPTION, recorder } from "../06-record.ts";

export const THREE_LANGUAGES = [...LANGUAGES, "es"];

// One task per language, now three.
export const decomposeThree: NodeDecomposer = async () => ({
  subgoals: THREE_LANGUAGES.map((lang) => ({
    goal: `Translate into ${lang}`,
    independent: true,
    scope: [lang]
  }))
});

// A draft gets step 1's check. The joined drafts get it once per language, Spanish included.
export const checkThree: NodeCertifier = async (node) => {
  if (node.goal.startsWith("Translate into ")) return check(node);
  const drafts = node.output as Record<string, string>;
  const certificates = await Promise.all(
    THREE_LANGUAGES.map((lang) =>
      check({ ...node, goal: `Translate into ${lang}`, output: drafts[lang] ?? "" })
    )
  );
  const failed = certificates.filter((certificate) => certificate.verdict !== "pass");
  if (failed.length === 0) return certificates[0]!;
  const evidence = failed.map((certificate) => certificate.evidence).join("; ");
  return { verdict: "fail", evidence, certificateKind: "execute" };
};

/** The reply the scripted model plays for Spanish. */
export const SPANISH = [
  "cart = Tienes {count} artículos en tu carrito.",
  "greeting = Bienvenido de nuevo, {name}.",
  "shipping = Tu pedido se envía el {date}."
].join("\n");
const reply = (ask: string) => (ask.startsWith("Translate into es") ? SPANISH : replyTo(ask));

export async function main() {
  console.log(CAPTION); // a scripted recording carries its caption, as in step 6
  const record = recorder();
  const { provider } = scriptedModel(reply);
  const run = await translate(provider, {
    decompose: decomposeThree,
    check: checkThree,
    onEvent: record.onEvent
  });
  console.log("");
  for (const line of summary(run).slice(0, 4)) console.log(line);
  return { ...run, lines: record.lines };
}

if (process.argv[1] === import.meta.filename) await main();
