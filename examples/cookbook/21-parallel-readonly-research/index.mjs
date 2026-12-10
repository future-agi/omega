/**
 * Cookbook 21: a fast, read-only research agent.
 *
 * A research agent that searches a paper library, reads abstracts and saves a note. Four runtime tool
 * controls make it fast and bounded:
 *
 *   - toolConcurrency: read-only calls planned in the same turn run in parallel;
 *   - maxToolCalls: a hard cap on planned tool calls for the whole run;
 *   - projectResultForModel: the model sees a compact view of a big result, the caller keeps it all;
 *   - repeatPolicy "reuse-until-mutation": an identical read with no write since is not run again.
 *
 * Keyless by default (a scripted model plays the LLM and the library is in-memory). With
 * OMEGA_LIVE_VERTEX=1 it runs on Gemini through Vertex AI, capped at three model calls.
 *
 *     node examples/cookbook/21-parallel-readonly-research/index.mjs
 */
import { InMemoryTraceSink, createOmega, tool } from "@omega/core";
import { isMain } from "../_shared/fixtures.mjs";
import { isLive, lastToolOutputs, liveOrScripted, toolOutputs } from "@omega/core/testing";

export const LIBRARY = [
  { id: "p1", title: "Retrieval-augmented generation for knowledge-intensive tasks", year: 2020 },
  { id: "p2", title: "Dense passage retrieval for open-domain question answering", year: 2020 },
  { id: "p3", title: "Self-RAG: learning to retrieve, generate and critique", year: 2023 },
  { id: "p4", title: "Lost in the middle: how language models use long contexts", year: 2023 },
  { id: "p5", title: "Corrective retrieval-augmented generation", year: 2024 },
  { id: "p6", title: "Retrieval heads in long-context language models", year: 2024 },
  { id: "p7", title: "Speculative decoding for faster inference", year: 2023 }
].map((paper) => ({ ...paper, abstract: `${paper.title}. (${paper.year}) ${"Longer abstract text. ".repeat(20).trim()}` }));

const delay = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

// 1. Three tools. Each body writes "start <tool> <arg>" and "end <tool> <arg>" to a shared timeline, so
//    you can see which calls overlapped.
export function createResearchTools({ latencyMs = 40 } = {}) {
  const timeline = [];
  const notes = [];

  // A read-only, idempotent search whose result is big. The model is shown only the projection; the
  // caller's toolResults keep every hit. repeatPolicy suppresses an identical search with no write since.
  const searchPapers = tool({
    name: "search_papers",
    description: "Search the paper library by keyword. Returns the number of hits and the top three ids and titles.",
    inputSchema: { query: "string" },
    annotations: { readOnly: true, idempotent: true, repeatPolicy: "reuse-until-mutation" },
    projectResultForModel: (output) => ({
      total: output.hits.length,
      top: output.hits.slice(0, 3).map(({ id, title }) => ({ id, title }))
    }),
    execute: ({ query }) => {
      timeline.push(`start search_papers ${query}`, `end search_papers ${query}`);
      const word = query.toLowerCase();
      return { query, hits: LIBRARY.filter((paper) => paper.title.toLowerCase().includes(word)) };
    }
  });

  // A slow read-only lookup. Several of these in one turn run in parallel.
  const fetchAbstract = tool({
    name: "fetch_abstract",
    description: "Fetch one paper's abstract by id.",
    inputSchema: { id: { type: "string", enum: LIBRARY.map((paper) => paper.id) } },
    annotations: { readOnly: true },
    execute: async ({ id }) => {
      timeline.push(`start fetch_abstract ${id}`);
      await delay(latencyMs);
      timeline.push(`end fetch_abstract ${id}`);
      const { title, year, abstract } = LIBRARY.find((paper) => paper.id === id);
      return { id, title, year, abstract };
    }
  });

  // A write (no readOnly annotation). It runs alone, in order, and resets the repeat guard.
  const saveNote = tool({
    name: "save_note",
    description: "Save a short research note.",
    inputSchema: { text: "string" },
    execute: async ({ text }) => {
      timeline.push("start save_note");
      await delay(5);
      notes.push(text);
      timeline.push("end save_note");
      return { saved: true, notes: notes.length };
    }
  });

  return { tools: [searchPapers, fetchAbstract, saveNote], timeline, notes };
}

/** The most calls of one tool that were running at the same moment, read from the timeline. */
export function maxInFlight(timeline, toolName) {
  let running = 0;
  let max = 0;
  for (const entry of timeline) {
    if (entry.startsWith(`start ${toolName}`)) max = Math.max(max, ++running);
    if (entry.startsWith(`end ${toolName}`)) running -= 1;
  }
  return max;
}

// 2. The scripted model: search, then read the top three abstracts in one turn (and, by mistake, repeat
//    the search), then save a note, then answer. A live model plans its own calls.
export const QUESTION = "What do recent papers say about retrieval? Read the top abstracts and save a one-line note.";

export const SCRIPTED_TURNS = [
  { content: "", toolCalls: [{ id: "search_1", name: "search_papers", arguments: { query: "retrieval" } }] },
  (request) => {
    const [search] = lastToolOutputs(request);
    return {
      content: "",
      toolCalls: [
        ...search.output.top.map((hit, index) => ({ id: `fetch_${index + 1}`, name: "fetch_abstract", arguments: { id: hit.id } })),
        { id: "search_2", name: "search_papers", arguments: { query: "retrieval" } }
      ]
    };
  },
  (request) => {
    const read = lastToolOutputs(request).filter((result) => result.name === "fetch_abstract");
    const text = `retrieval: ${read.map((result) => `${result.output.title} (${result.output.year})`).join("; ")}`;
    return { content: "", toolCalls: [{ id: "note_1", name: "save_note", arguments: { text } }] };
  },
  (request) => {
    const years = toolOutputs(request).filter((result) => result.name === "fetch_abstract").map((result) => result.output.year);
    return `I read ${years.length} abstracts on retrieval (${Math.min(...years)}-${Math.max(...years)}) and saved a one-line note.`;
  }
];

export function createModel() {
  return liveOrScripted({ scripted: { id: "scripted-research", turns: SCRIPTED_TURNS }, maxCalls: 3 });
}

// 3. The app. `toolConcurrency` lets up to four read-only calls of one turn run at once. `trace` is an
//    in-memory sink so the run's events can be inspected.
export function createResearchApp({ model, tools, toolConcurrency = 4, maxTurns, trace = new InMemoryTraceSink() }) {
  return createOmega({
    providers: [model],
    tools,
    toolConcurrency,
    trace,
    ...(maxTurns !== undefined ? { maxTurns } : {}),
    agents: [
      {
        id: "researcher",
        name: "Researcher",
        instructions:
          "You research a paper library. Search first, then fetch every abstract you need in the same turn, " +
          "then save one short note with save_note, then answer in one or two sentences.",
        model: model.id,
        tools: tools.map((definition) => definition.name)
      }
    ]
  });
}

// 4. The run. maxToolCalls is a per-run option of the runtime; app.run() forwards it to the agent's run.
export async function runResearch({ model = createModel(), question = QUESTION, toolConcurrency = 4, maxToolCalls = 8, maxTurns, latencyMs } = {}) {
  const research = createResearchTools(latencyMs !== undefined ? { latencyMs } : {});
  const trace = new InMemoryTraceSink();
  const app = createResearchApp({ model, tools: research.tools, toolConcurrency, maxTurns, trace });
  const output = await app.run("researcher", question, { maxToolCalls });
  return { output, timeline: research.timeline, notes: research.notes, trace, app };
}

if (isMain(import.meta.url)) {
  const { output, timeline, notes } = await runResearch(isLive() ? { maxTurns: 1 } : {});
  console.log("answer:", output.content);
  for (const result of output.toolResults) {
    const tag = result.metadata?.repeatSuppressed ? ` (repeat of ${result.metadata.priorCallId}, not run)` : "";
    console.log(`tool ${result.name} ${result.id} ok=${result.ok}${tag}`);
  }
  console.log(`fetch_abstract calls in flight at once: ${maxInFlight(timeline, "fetch_abstract")}`);
  const search = output.toolResults.find((result) => result.name === "search_papers" && result.ok && !result.metadata?.repeatSuppressed);
  if (search !== undefined) {
    const shown = output.messages.find((message) => message.role === "tool" && message.toolCallId === search.id);
    console.log(`search_papers returned ${search.content.hits.length} hits; the model was shown ${shown.content}`);
  }
  console.log("notes:", JSON.stringify(notes));
}
