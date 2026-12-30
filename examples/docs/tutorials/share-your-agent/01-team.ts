// Tutorial "Share your agent, team or skill", step 1: the whole team in one file. A translator
// agent translates your app's strings into one language per task, the tasks run in parallel, and a
// check the translators do not control accepts a translation only when every {placeholder} is kept.
import {
  agent,
  createProviderFromModel,
  runAgent,
  runVerifiedTaskTree,
  type ChildComposer,
  type ModelProvider,
  type NodeCertifier,
  type NodeDecomposer,
  type OmegaAgent,
  type SkillRegistry,
  type TreeEvent
} from "@future-agi/omega-core";

/** Your app's strings. The app fills in each {placeholder} when it shows the string. */
export const STRINGS: Readonly<Record<string, string>> = {
  cart: "You have {count} items in your cart.",
  greeting: "Welcome back, {name}.",
  shipping: "Your order ships on {date}."
};
export const LANGUAGES = ["fr", "de"];
const languageOf = (goal: string) => /^Translate into (\w+)/.exec(goal)?.[1];

/** What a draft gets wrong: a string it leaves out, or a placeholder it drops. */
function problemsIn(language: string, draft = ""): string[] {
  const lines = new Map(draft.split("\n").map((line) => [line.split(" = ")[0]!.trim(), line]));
  return Object.entries(STRINGS).flatMap(([key, english]) => {
    const line = lines.get(key);
    if (line === undefined) return [`${language} has no ${key}`];
    const dropped = (english.match(/\{\w+\}/g) ?? []).filter((token) => !line.includes(token));
    return dropped.map((token) => `${language} ${key} drops ${token}`);
  });
}

// The check. It runs on each language's draft, then on all of them together.
export const check: NodeCertifier = async (node) => {
  const language = languageOf(node.goal);
  const drafts = language
    ? { [language]: String(node.output) }
    : (node.output as Record<string, string>); // (1)
  const problems = (language ? [language] : LANGUAGES).flatMap((lang) =>
    problemsIn(lang, drafts[lang])
  );
  return {
    verdict: problems.length === 0 ? "pass" : "fail",
    evidence: problems.length === 0 ? "every placeholder kept" : problems.join("; "),
    certificateKind: "execute" // (2)
  };
};

// One task per language, and the verified drafts joined back together.
export const decompose: NodeDecomposer = async () => ({
  subgoals: LANGUAGES.map((lang) => ({
    goal: `Translate into ${lang}`,
    independent: true,
    scope: [lang]
  }))
});
export const compose: ChildComposer = (_parent, children) =>
  Object.fromEntries(children.map((child) => [languageOf(child.goal)!, String(child.output)]));

export function translator(model: string): OmegaAgent {
  return agent({
    name: "Translator",
    instructions:
      "Translate the strings you are given. Answer one line per string: key = text. " +
      "Keep every {placeholder} exactly as written.",
    model,
    tools: []
  });
}

export interface TeamOptions {
  readonly translator?: OmegaAgent;
  readonly skills?: SkillRegistry;
  readonly check?: NodeCertifier;
  readonly decompose?: NodeDecomposer;
  readonly onEvent?: (event: TreeEvent) => void;
}

export async function translate(provider: ModelProvider, options: TeamOptions = {}) {
  const spec = options.translator ?? translator(provider.id); // (1)
  const strings = Object.entries(STRINGS).map(([key, text]) => `${key} = ${text}`).join("\n");
  const rejected = new Map<string, string>();
  const tree = await runVerifiedTaskTree("Translate the app strings", {
    solve: async (node, { feedback }) => {
      if (feedback) rejected.set(node.goal, feedback);
      const retry = feedback ? `\nYour last draft was rejected: ${feedback}` : ""; // (2)
      const run = await runAgent(spec, `${node.goal}:\n${strings}${retry}`, {
        providers: [provider],
        ...(options.skills ? { skills: options.skills } : {})
      });
      return { output: String(run.content) };
    },
    certify: options.check ?? check,
    decompose: options.decompose ?? decompose,
    compose,
    fanOut: { decide: () => ({ kind: "fan-out", reason: "one task per language" }) }, // (3)
    maxDepth: 1,
    maxAttemptsPerNode: 2,
    ...(options.onEvent ? { onEvent: options.onEvent } : {})
  });
  return { tree, rejected };
}

/** The lines the team prints: each language's verdict, then the translations. */
export function summary({ tree, rejected }: Awaited<ReturnType<typeof translate>>): string[] {
  const lines: string[] = [];
  for (const node of tree.nodes.filter((candidate) => languageOf(candidate.goal))) {
    const why = rejected.get(node.goal);
    const tries = `${node.attempts} attempt${node.attempts === 1 ? "" : "s"}`;
    const retry = why === undefined ? "" : `, first draft rejected: ${why}`;
    lines.push(`${languageOf(node.goal)} ${node.status} after ${tries}${retry}`);
  }
  lines.push(`all ${tree.root.status}${tree.root.evidence ? ` by composition: ${tree.root.evidence}` : ""}`);
  const output = (tree.root.output ?? {}) as Record<string, string>;
  for (const [lang, text] of Object.entries(output)) lines.push("", `[${lang}]`, text);
  return lines;
}

export async function main(
  provider: ModelProvider = createProviderFromModel("openai:gpt-6-luna")
) {
  const run = await translate(provider);
  for (const line of summary(run)) console.log(line);
  return run;
}

if (process.argv[1] === import.meta.filename) {
  const { providerFromCommandLine } = await import("./model.ts"); // run it on a real model
  await main(providerFromCommandLine());
}
