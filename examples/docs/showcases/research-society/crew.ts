// The crew: a planner that splits the question into independent facets, and one researcher per
// facet. A researcher searches, reads and records claims; when it needs arithmetic and has no tool
// for it, it forges one.
import {
  agent,
  createOmega,
  jsonObjectOutput,
  runAgent,
  type ForgedToolStore,
  type HarnessHandle,
  type ModelProvider,
  type ParallelUnit,
  type TraceSink
} from "@omega/core";
import type { ClaimDesk } from "./claims.ts";
import { createSocietyForge, forgeReview } from "./forge.ts";
import { readSource, webSearch } from "./sources.ts";

export interface Facet {
  readonly id: string;
  readonly question: string;
}

export async function planFacets(provider: ModelProvider, question: string): Promise<Facet[]> {
  const planner = agent({
    name: "Planner",
    instructions: "You plan research. Split the question into two to five facets that " +
      "researchers can answer independently. Give each a one-word id and one question.",
    model: provider.id,
    output: jsonObjectOutput({ // (1)
      facets: {
        type: "array",
        items: {
          type: "object",
          required: ["id", "question"],
          properties: { id: { type: "string" }, question: { type: "string" } }
        }
      }
    })
  });
  const app = createOmega({ providers: [provider], agents: [planner] });
  const { value } = await app.runJson<{ facets: Facet[] }>(question);
  return value.facets;
}

export const RESEARCHER_INSTRUCTIONS =
  "You research one facet of a question. Search the web, read the most relevant page, and record " +
  "each finding with note_claim, quoting the page word for word. Record only what a page says. " +
  "Never do arithmetic yourself: use a tool, and if you have none, call forge_tool first. " +
  "End with two sentences on what you found.";

export interface CrewParts {
  readonly provider: ModelProvider;
  readonly harness: HarnessHandle;
  readonly claims: ClaimDesk;
  readonly tools: ForgedToolStore;
  readonly trace: TraceSink;
}

export async function research(unit: ParallelUnit, parts: CrewParts): Promise<string> {
  const member = `researcher-${unit.id}`;
  const forge = createSocietyForge({ ...parts, store: parts.tools, member }); // (2)
  const researcher = agent({
    name: member,
    instructions: RESEARCHER_INSTRUCTIONS,
    model: parts.provider.id,
    tools: [
      webSearch,
      readSource,
      parts.claims.noteClaim(unit.id),
      ...forge.registeredTools() // (3)
    ]
  });
  const run = await runAgent(researcher, unit.subtask, {
    providers: [parts.provider],
    toolForgeEngine: forge, // (4)
    ...forgeReview,
    trace: parts.trace,
    maxTurns: 10
  });
  return String(run.content);
}

