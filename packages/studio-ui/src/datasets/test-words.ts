// What the Tests sheet says about a kept test (STUDIO-10X §4 and §6.15; verdict S1-r9 #3): one concern, pure. A test
// is what a turn was given and the answer it gave, said as the story says them (the message, then how many earlier
// messages came with it; the answer by the answer rules, never a runtime record), and where it was kept from (the
// step's name on the map, never a node id or a run id, calm rule 9). An agent's tests are the ones kept from it, plus
// the ones written by hand; a test kept from another agent is never offered to this one.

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

/** This agent's tests: kept from it, or written by hand (kept from no agent). */
export function agentDatasets(datasets: readonly StudioDatasetSummary[], entryId: string): StudioDatasetSummary[] {
  return datasets.filter((item) => (item.entries ?? []).length === 0 || (item.entries ?? []).includes(entryId));
}

/** What a new test set of this agent is called until somebody names it. */
export const newSetName = (entryId: string): string => (STUDIO_DATASET_NAME_PATTERN.test(entryId) ? entryId : "dataset");

/** Said wherever a set's name is typed that cannot be one. */
export const NAME_PROBLEM = "Letters, digits, _ and - only (it is the file name).";

/** Said wherever a split is typed. */
export const SPLIT_PROBLEM = "A split is 1 to 64 letters, digits or . _ : -, starting with a letter or digit.";
