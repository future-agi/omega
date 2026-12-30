// Tutorial "Share your agent, team or skill", step 2: run the team with no API key. A scripted
// model plays the translators, so anyone who clones your repository can run the team and watch the
// check work. The tree, the fan-out and the check are the real runtime. Nothing leaves the machine.
import type { ModelProvider, ModelRequest, ModelResponse } from "@future-agi/omega-core";
import { summary, translate } from "./01-team.ts";

/** The replies the scripted model plays: one translation per language. */
export const REPLIES: Readonly<Record<string, string>> = {
  fr: [
    "cart = Vous avez {count} articles dans votre panier.",
    "greeting = Bon retour, {name}.",
    "shipping = Votre commande part le {date}."
  ].join("\n"),
  de: [
    "cart = Sie haben {count} Artikel im Warenkorb.",
    "greeting = Willkommen zurück, {name}.",
    "shipping = Ihre Bestellung wird am {date} versandt."
  ].join("\n")
};
/** A first French draft that drops {count}, so the run shows your check refusing it. */
export const FIRST_FR_DRAFT = REPLIES.fr!.replace("{count} articles", "des articles");

/** The scripted reply to one request: the translation it asks for, by its first line. */
export function replyTo(ask: string): string {
  const language = /^Translate into (\w+)/.exec(ask)?.[1] ?? "";
  const reply = REPLIES[language];
  if (reply === undefined) throw new Error(`no scripted reply for: ${ask.slice(0, 60)}`); // (1)
  const retry = ask.includes("Your last draft was rejected");
  return language === "fr" && !retry ? FIRST_FR_DRAFT : reply; // (2)
}

/** A model that answers with `reply` (replyTo unless you pass another), and keeps every request. */
export function scriptedModel(reply = replyTo) {
  const requests: ModelRequest[] = [];
  const provider: ModelProvider = {
    id: "scripted", // (3)
    supports: ["text"],
    async generate(request): Promise<ModelResponse> {
      requests.push(request);
      const last = request.messages.at(-1);
      return { content: reply(typeof last?.content === "string" ? last.content : "") };
    }
  };
  return { provider, requests };
}

export async function main() {
  const { provider, requests } = scriptedModel();
  const run = await translate(provider);
  for (const line of summary(run)) console.log(line);
  return { ...run, requests };
}

if (process.argv[1] === import.meta.filename) await main();
