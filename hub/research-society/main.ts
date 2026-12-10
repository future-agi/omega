// A research society. A planner splits a question into facets; one researcher per facet searches, reads and
// records claims with their quotes; a check that reads the saved page decides which claims count; a
// reviewer reopens the facets that have none; the report cites only verified claims. With no key
// scripted models play the planner and the researchers.
import { createOmega, runAgent, tool, type ModelProvider, type ModelRequest } from "@omega/core";
import { liveOrScripted, toolOutputs } from "@omega/core/testing";

export const QUESTION = "Should Norhaven Transit move the Harbour depot's buses to battery power?";
export const PAGES = [
  { url: "norhaven.example/fleet", text: "The Harbour depot runs 40 diesel buses. Each bus uses 38 litres of diesel per 100 km and the depot logs 2 million km a year." },
  { url: "norhaven.example/costs", text: "A diesel bus costs 500 thousand euros to run per year. A battery bus costs 400 thousand euros to run per year, including charging." },
  { url: "norhaven.example/grid", text: "The Harbour depot grid connection supports 25 chargers. A full conversion of 40 buses needs 40 chargers." },
  { url: "norhaven.example/pilot", text: "In the 2025 pilot, 6 battery buses completed 97 percent of their scheduled trips in winter." }
];

export interface Facet { id: string; question: string }
export interface Claim { facet: string; claim: string; quote: string; url: string; verified: boolean; why?: string }

const FACETS: Facet[] = [
  { id: "fleet", question: "How large is the depot's diesel fleet and how much does it burn?" },
  { id: "cost", question: "What do diesel and battery buses cost to run?" },
  { id: "grid", question: "Can the depot's grid connection charge a full fleet?" },
  { id: "winter", question: "Did battery buses cope with winter in the pilot?" }
];
const PAGE_OF: Record<string, string> = { fleet: "fleet", cost: "costs", grid: "grid", winter: "pilot" };
const QUOTES: Record<string, [string, string]> = {
  fleet: ["The Harbour depot runs 40 diesel buses.", "The depot runs 40 diesel buses."],
  cost: ["A diesel bus costs 500 thousand euros to run per year. A battery bus costs 400 thousand euros to run per year, including charging.", "A battery bus costs 20 percent less to run than a diesel bus (400 against 500 thousand euros a year)."],
  grid: ["The Harbour depot grid connection supports 25 chargers. A full conversion of 40 buses needs 40 chargers.", "The grid connection supports 25 chargers, fewer than the 40 a full conversion needs."],
  winter: ["In the 2025 pilot, 6 battery buses completed 97 percent of their scheduled trips in winter.", "Battery buses completed 97 percent of scheduled winter trips in the pilot."]
};

const pageNamed = (name: string) => PAGES.find((page) => page.url.endsWith(`/${name}`));

/** The check, run on the saved page and not on what the researcher says. */
export function checkClaim(url: string, quote: string, claim: string): { ok: boolean; why?: string } {
  const page = PAGES.find((entry) => entry.url === url);
  if (!page) return { ok: false, why: `no page at ${url}` };
  if (!page.text.includes(quote)) return { ok: false, why: `the quote is not word for word in ${url}` };
  const numbers = (text: string) => (text.match(/\d+(?:\.\d+)?/g) ?? []).map(Number);
  const quoted = numbers(quote);
  const change = (a: number, b: number) => Math.abs(Math.round(((b - a) / a) * 1000) / 10);
  const derived = (n: number) => quoted.some((a) => quoted.some((b) => a !== b && change(a, b) === n));
  for (const n of numbers(claim)) if (!quoted.includes(n) && !derived(n)) return { ok: false, why: `${n} is not in the quote` };
  return { ok: true };
}

export function researchTools(claims: Claim[], facet: string) {
  return [
    tool({ name: "search_pages", description: "List the pages that may answer a question: url and first words.", inputSchema: { query: "string" }, annotations: { readOnly: true }, execute: () => ({ pages: PAGES.map((page) => ({ url: page.url, start: page.text.slice(0, 40) })) }) }),
    tool({ name: "read_page", description: "Read one page by url.", inputSchema: { url: "string" }, annotations: { readOnly: true }, execute: ({ url }: { url: string }) => ({ url, text: PAGES.find((page) => page.url === url)?.text ?? "No such page." }) }),
    tool({
      name: "note_claim",
      description: "Record a finding with the words you quote and the page you quote. It counts only if the check finds the quote in that page.",
      inputSchema: { claim: "string", quote: "string", url: "string" },
      execute: ({ claim, quote, url }: { claim: string; quote: string; url: string }) => {
        const verdict = checkClaim(url, quote, claim);
        claims.push({ facet, claim, quote, url, verified: verdict.ok, ...(verdict.why ? { why: verdict.why } : {}) });
        return verdict.ok ? { decision: "verified" } : { decision: "refused", why: verdict.why ?? "" };
      }
    })
  ];
}

const askOf = (request: ModelRequest) => String(request.messages.filter((m) => m.role === "user").at(-1)?.content ?? "");

export function createModel() {
  const tries = new Map<string, number>();
  const respond = (request: ModelRequest) => {
    const ask = askOf(request);
    if (ask.startsWith("Plan:")) return { content: JSON.stringify({ facets: FACETS }) };
    const facet = /facet (\w+):/.exec(ask)?.[1] ?? "fleet";
    const outputs = toolOutputs<any>(request);
    if (outputs.length === 0) return { content: "", toolCalls: [{ id: "s", name: "search_pages", arguments: { query: ask } }] };
    const last = outputs.at(-1)!.output;
    if (last.pages) return { content: "", toolCalls: [{ id: "r", name: "read_page", arguments: { url: pageNamed(PAGE_OF[facet]!)!.url } }] };
    const [good, claim] = QUOTES[facet]!;
    if (last.text) {
      const invented = facet === "cost" && !tries.has(facet);
      tries.set(facet, 1);
      return { content: "", toolCalls: [{ id: "n", name: "note_claim", arguments: { claim: invented ? "A battery bus costs 20 percent less to run." : claim, quote: invented ? "Battery buses cut running costs by 20 percent." : good, url: pageNamed(PAGE_OF[facet]!)!.url } }] };
    }
    if (last.decision === "refused") return { content: "", toolCalls: [{ id: "n2", name: "note_claim", arguments: { claim, quote: good, url: pageNamed(PAGE_OF[facet]!)!.url } }] };
    return { content: `Recorded one verified claim for ${facet}.` };
  };
  return liveOrScripted({ maxCalls: Number(process.env.OMEGA_HUB_MAX_CALLS ?? 80), scripted: { id: "scripted-research", turns: Array.from({ length: 80 }, () => respond) } });
}

/** The planner's facets, parsed by `app.runJson`, which also takes a reply wrapped in a code fence or in prose. */
export async function planFacets(model: ModelProvider, question: string): Promise<Facet[]> {
  const planner = { id: "planner", name: "Planner", instructions: "Split the question into exactly four facets researchers can answer independently. Reply with JSON {\"facets\":[{id,question}]} where each id is a one-word string such as fleet.", model: model.id, tools: [] };
  return (await createOmega({ providers: [model], agents: [planner] }).runJson<{ facets: Facet[] }>("planner", `Plan: ${question}`)).value.facets.map((facet) => ({ ...facet, id: String(facet.id) }));
}

export async function investigate(question = QUESTION) {
  const model = createModel();
  const facets = await planFacets(model, question);
  const claims: Claim[] = [];
  const researchOne = (facet: Facet) =>
    runAgent({ name: `Researcher ${facet.id}`, instructions: "Search, read the most relevant page and record each finding with note_claim, quoting the page word for word. If a claim is refused, quote the page correctly.", model: model.id, tools: researchTools(claims, facet.id) }, `facet ${facet.id}: ${facet.question}`, { providers: [model], maxTurns: 8 });
  // two researchers at a time
  for (let at = 0; at < facets.length; at += 2) await Promise.all(facets.slice(at, at + 2).map(researchOne));
  const accepted = facets.filter((facet) => claims.some((claim) => claim.facet === facet.id && claim.verified)).map((facet) => facet.id);
  const reopened = facets.filter((facet) => !accepted.includes(facet.id));
  for (const facet of reopened) await researchOne(facet);
  return { facets, claims, accepted, reopened: reopened.map((facet) => facet.id) };
}

/** The report: verified claims only, each with the page it rests on. */
export function report({ facets, claims }: Awaited<ReturnType<typeof investigate>>): string[] {
  const out: string[] = [];
  for (const facet of facets) for (const claim of claims.filter((entry) => entry.facet === facet.id && entry.verified)) out.push(`${facet.id.padEnd(7)} ${claim.claim} [${claim.url}]`);
  return out;
}

if (process.argv[1] === import.meta.filename) {
  const result = await investigate();
  console.log(`question: ${QUESTION}`);
  console.log(`facets: ${result.facets.map((facet) => facet.id).join(", ")}`);
  for (const claim of result.claims) console.log(`${claim.verified ? "verified" : "refused "} ${claim.facet.padEnd(6)} ${claim.verified ? claim.claim : claim.why}`);
  console.log("report:");
  for (const line of report(result)) console.log(`  ${line}`);
}
