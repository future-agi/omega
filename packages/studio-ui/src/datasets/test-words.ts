// What the Tests sheet says about a kept test (STUDIO-10X §4 and §6.15; verdict S1-r9 #3): one concern, pure. A test
// is what a turn was given and the answer it gave, said as the story says them (the message, then how many earlier
// messages came with it; the answer by the answer rules, never a runtime record), and where it was kept from (the
// step's name on the map, never a node id or a run id, calm rule 9). An agent's tests are the ones kept from it, and the
// written or imported ones in a file with its name; another agent's are never offered to this one, and a file that names no
// agent is given to one only when somebody says so.

import { STUDIO_DATASET_NAME_PATTERN, type StudioDatasetRowSource, type StudioDatasetSummary, type StudioGraphDocument } from "@omega/studio-protocol/client";
import { nodeName } from "../graph/node-words.js";
import { answerShape, answerText } from "../render/answer-shape.js";
import { isRecord } from "../util/shared-guards.js";


/** One line of words, whole (the view wraps it; nothing is cut with "…", calm rule 15). */
function oneLine(text: string): string {
  return text.replace(/\s+/g, " ").trim();
}

/** What the test gives the agent: the message ("… · with 2 earlier messages"), else the input by the answer rules. */
export function testInputWords(input: unknown): string {
  if (isRecord(input) && typeof input.message === "string") {
    const earlier = Array.isArray(input.messages) ? input.messages.length : Array.isArray(input.history) ? input.history.length : 0;
    return `${oneLine(input.message)}${earlier === 0 ? "" : ` · with ${earlier} earlier ${earlier === 1 ? "message" : "messages"}`}`;
  }
  // An input of one text field (`{"question": "Which lane?"}`) says that text, as the form it came from showed it.
  const only = isRecord(input) ? Object.values(input) : [];
  if (only.length === 1 && typeof only[0] === "string") return oneLine(only[0]);
  const text = oneLine(answerText(answerShape(input)));
  return text === "" ? "Nothing" : text;
}

/** The answer it was kept with, by the answer rules (an agent's record shows what it said, never its ids). */
export function testAnswerWords(output: unknown): string {
  const text = oneLine(answerText(answerShape(output)));
  return text === "" ? "No answer" : text;
}

/** "Kept from Write the reply" (the step's name on the map), or "Written by hand". */
export function keptFromWords(source: StudioDatasetRowSource | null, graph: StudioGraphDocument | undefined): string {
  if (source === null) return "Written by hand";
  const node = graph?.entryId === source.entryId ? graph.nodes.find((item) => item.id === source.nodeId) : undefined;
  return node === undefined ? "Kept from a turn" : `Kept from ${nodeName(node)}`;
}

/** What a new test set of this agent is called until somebody names it: its id, as a file name. */
export function newSetName(entryId: string): string {
  const name = entryId.replace(/[^A-Za-z0-9_-]/g, "-");
  return STUDIO_DATASET_NAME_PATTERN.test(name) ? name : "dataset";
}

/** The name of this agent's first test set: its own, or the next one ("support--2") where another file has that name. */
export function firstSetName(datasets: readonly StudioDatasetSummary[], entryId: string): string {
  const own = newSetName(entryId);
  const taken = (name: string) => datasets.some((item) => item.name === name);
  for (let at = 1; ; at += 1) {
    const name = at === 1 ? own : `${own.slice(0, 58)}--${at}`;
    if (!taken(name)) return name;
  }
}

/** Whether a set has the name that firstSetName gives this agent's. */
const isNamedFor = (name: string, entryId: string): boolean => {
  const own = newSetName(entryId);
  return own !== "dataset" && (name === own || (name.startsWith(`${own.slice(0, 58)}--`) && /^\d+$/.test(name.slice(Math.min(own.length, 58) + 2))));
};
const namesNoAgent = (item: StudioDatasetSummary): boolean => (item.entries ?? []).length === 0;

/** This agent's tests: kept from it, or written or imported in a file with its name. */
export function agentDatasets(datasets: readonly StudioDatasetSummary[], entryId: string): StudioDatasetSummary[] {
  return datasets.filter((item) => (namesNoAgent(item) ? isNamedFor(item.name, entryId) : item.entries.includes(entryId)));
}

/** The sets that nobody can tell an agent for: no test in them was kept from one, and no agent of the project (`agents`: their ids) has their name. */
export function openDatasets(datasets: readonly StudioDatasetSummary[], agents: readonly string[]): StudioDatasetSummary[] {
  return datasets.filter((item) => namesNoAgent(item) && !agents.some((entryId) => isNamedFor(item.name, entryId)));
}

/** Said wherever a set's name is typed that cannot be one. */
export const NAME_PROBLEM = "Letters, digits, _ and - only (it is the file name).";

/** Said wherever a split is typed. */
export const SPLIT_PROBLEM = "A split is 1 to 64 letters, digits or . _ : -, starting with a letter or digit.";
