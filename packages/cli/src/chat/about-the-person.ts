/**
 * "What do you know about me?" A search finds a saved fact by the words it shares with the question, and this question shares none
 * with "The user's landlord is Mr Okafor". So it gets what was saved for this project and this person as a whole: first what the search found,
 * such as "always answer me in German", then the newest.
 */
import type { AgentSpec, MemoryQuery, MemorySearchResult, MemoryStore } from "@omega/core";
import { ownField } from "../own-fields.js";
import { isUserFactRecord, listProjectMemoryRecords } from "./memory-operator.js";

/** The most saved facts that go along, and the letters of those that the search had not found, together. */
export const FACTS_ABOUT_THE_PERSON = 40;
const LETTERS = 4_000;

/** Read without accents: "über", "qué" and "você" are "uber", "que" and "voce" here. */
const LATIN: readonly RegExp[] = [
  /\bwho am i\b/u,
  /\bwhat (?:do|can|did) (?:you|u) (?:still |already |actually |really )?(?:know|remember|recall|have saved|have stored)(?: about (?:me|us|myself)\b|\s*[?.!]*$)/u,
  /\b(?:know|remember|recall|saved|stored|learned|learnt) about (?:me|us|myself)\b/u,
  /\btell me (?:all |everything |something |what you know )?about (?:me|myself)\b/u,
  /\bwhat have i told you\b/u,
  /\bwer bin ich\b/u,
  /\bwas (?:wei(?:ß|ss)t|merkst|kennst) du\b.{0,30}\b(?:uber|von) mi(?:ch|r)\b/u,
  /\bwas hast du dir\b.{0,30}\b(?:gemerkt|gespeichert)\b/u,
  /\b(?:que|qu') (?:sabes|recuerdas) (?:de|sobre) mi\b/u,
  /\bquien soy\b/u,
  /\b(?:sais|savez|souviens|souvenez)[- ](?:tu|vous)\b.{0,12}\b(?:de|sur) moi\b/u,
  /\bqui suis[- ]je\b/u,
  /\bo que (?:voce |tu )?(?:sabe|sabes|lembra|lembras) (?:de|sobre) mim\b/u,
  /\bquem sou eu\b/u,
  /\b(?:cosa|che) (?:sai|ricordi) (?:di|su) me\b/u,
  /\bchi sono io\b/u,
];
const OTHERS: readonly RegExp[] = [
  /मेरे बारे में/u,
  /(?:знаешь|помнишь|знаете|помните) (?:обо мне|про меня)/u,
  /кто я[?\s]*$/u,
  /[你您].{0,6}(?:知道|记得|記得|了解).{0,6}我(?![们們])/u,
  /(?:私|僕|俺)(?:について|のこと).{0,12}(?:知って|覚えて)/u,
  /나(?:에 대해|에 대해서|를).{0,10}(?:알|기억)/u,
];

/** Whether the last line of `text`, which is the message, asks what is known about the person who writes it. */
export function asksAboutThePerson(text: string): boolean {
  const asked = (text.trim().split("\n").at(-1) ?? "").slice(0, 400).toLowerCase();
  const plain = asked.normalize("NFD").replace(/\p{M}/gu, "").replace(/\s+/gu, " ");
  return LATIN.some((one) => one.test(plain)) || OTHERS.some((one) => one.test(asked));
}

/** `hits` of a search, with every saved fact of the query's project and person first when its text asks for them. */
export async function withFactsAboutThePerson(
  store: MemoryStore,
  query: MemoryQuery,
  hits: MemorySearchResult[],
  agentId: string,
): Promise<MemorySearchResult[]> {
  const projectId = ownField(query, "workspaceId");
  if (projectId === undefined || !asksAboutThePerson(ownField(query, "text") ?? "")) return hits;
  const userId = ownField(query, "ownerId");
  const scopes = ownField(query, "scopes");
  const records = await listProjectMemoryRecords(store, {
    projectId,
    sessionId: "",
    agentId,
    ...(userId !== undefined ? { userId } : {}),
  }).catch(() => []);
  const found = hits
    .filter(({ record }) => isUserFactRecord(record))
    .slice(0, FACTS_ABOUT_THE_PERSON);
  const ids = new Set(found.map(({ record }) => record.id));
  let left = LETTERS;
  const newest = records
    .filter((record) => isUserFactRecord(record) && record.content.length > 0)
    .filter(({ id, scope }) => !ids.has(id) && (scopes === undefined || scopes.includes(scope)))
    .slice(0, FACTS_ABOUT_THE_PERSON - found.length)
    .filter(({ content }) => (left -= content.length) >= 0)
    .map((record): MemorySearchResult => ({ record, score: 1, reason: "saved about the person" }));
  for (const { record } of newest) ids.add(record.id);
  return [...found, ...newest, ...hits.filter(({ record }) => !ids.has(record.id))];
}

/** The agent of the line chat for the message `asked`: a run gives it a few places for memory, and this question needs one for each fact. */
export function withRoomForThePerson(spec: AgentSpec, asked: string): AgentSpec {
  const { memory } = spec;
  if (memory === undefined || typeof memory !== "object" || !asksAboutThePerson(asked)) return spec;
  return {
    ...spec,
    memory: { ...memory, topK: Math.max(memory.topK ?? 0, FACTS_ABOUT_THE_PERSON) },
  };
}
