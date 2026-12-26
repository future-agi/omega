/**
 * Facts from before there were rules, that are rules: "always answer in German" was saved as a fact and went along only with a message that looked
 * like it. They are looked for once in each project, with one small request, and never moved without the person's yes: who said a fact that a model
 * saved is not written anywhere. A no leaves them where they are; `/memory` can make a rule of any fact later.
 */
import { createHash } from "node:crypto";
import { existsSync, mkdirSync, writeFileSync } from "node:fs";
import path from "node:path";
import type { MemoryStore } from "@omega/core";
import {
  isUserFactRecord,
  listProjectMemoryRecords,
  type MemoryProjectScope,
} from "./memory-operator.js";
import { whyNotSaved } from "./remember-said.js";
import { type ChatRules, ruleProject, rulesFolder, saveRule } from "./rules.js";
import type { SortSaid } from "./sort-said.js";

export interface OldRule {
  readonly words: string;
  readonly everyChat: boolean;
}

/** More than this many are not sorted at once: the newest are. */
const MOST_FACTS = 40;

function lookedFile({ place }: ChatRules): string {
  const project = createHash("sha256")
    .update(`${place.whose ?? ""}\0${ruleProject(place.workspaceRoot)}`)
    .digest("hex");
  return path.join(rulesFolder(place.env), "looked", project.slice(0, 24));
}

/** The saved facts of this project that are rules, the first time it is asked; none after that, and undefined while no model can say. */
export async function findOldRules(
  memory: MemoryStore,
  scope: MemoryProjectScope,
  rules: ChatRules,
  sort: SortSaid,
): Promise<readonly OldRule[] | undefined> {
  const looked = lookedFile(rules);
  if (existsSync(looked)) return [];
  const facts = (await listProjectMemoryRecords(memory, scope))
    .filter(isUserFactRecord)
    .slice(0, MOST_FACTS);
  if (facts.length === 0) return [];
  const kinds = await sort(facts.map(({ content }) => content));
  if (kinds === undefined) return undefined;
  mkdirSync(path.dirname(looked), { recursive: true, mode: 0o700 });
  writeFileSync(looked, "", { mode: 0o600 });
  return facts.flatMap(({ content }, nth) =>
    kinds[nth] === "every-chat" || kinds[nth] === "this-project"
      ? [{ words: content, everyChat: kinds[nth] === "every-chat" }]
      : [],
  );
}

/** Makes rules of the facts with these words. A fact goes once its rule was read back; the words of those that stayed facts come back. */
export async function makeRulesOf(
  memory: MemoryStore,
  scope: MemoryProjectScope,
  rules: ChatRules,
  facts: readonly { readonly words: string; readonly everyChat: boolean }[],
): Promise<{
  readonly now: readonly string[];
  readonly stayed: readonly string[];
  readonly why: readonly string[];
}> {
  const now: string[] = [];
  const stayed: string[] = [];
  const why = new Set<string>();
  const saved = (await listProjectMemoryRecords(memory, scope)).filter(isUserFactRecord);
  for (const { words, everyChat } of facts) {
    const kept = await saveRule(rules.place, { words, everyChat });
    if (kept.kind !== "saved") {
      stayed.push(words);
      why.add(whyNotSaved(kept));
      continue;
    }
    now.push(words);
    for (const { id, content } of saved)
      if (content === words) await memory.delete(id).catch(() => undefined);
  }
  return { now, stayed, why: [...why] };
}
