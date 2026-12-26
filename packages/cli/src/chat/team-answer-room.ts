/**
 * What a team gives back can be longer than the model can read: a hundred helpers with a page each are more than the
 * window of most models, and then the message ended with all their work done and paid. So an answer over its room is
 * saved whole in the workspace, and the model gets the beginning of every part, with the line to read on from.
 */
import type { JsonObject, JsonValue } from "@omega/core";
import { ownField } from "../own-fields.js";

/** Between the answers of two parts in `mergedArtifact`. */
const BETWEEN = "\n---\n";
/** The least that is shown of a part, while there is room for it. */
const LEAST_BYTES = 240;
/** Of a list that names every part, so many are given; the numbers in `admission` count all of them. */
const LISTED = 40;
/** The most of any other text, such as the one that says of every failed part why it failed. */
const SAID_BYTES = 6_000;

const bytes = (text: string): number => Buffer.byteLength(text, "utf8");
const isObject = (value: unknown): value is JsonObject =>
  value !== null && typeof value === "object" && !Array.isArray(value);

/** The longest start of `text` in `room` bytes, up to the end of a word. */
function startOf(text: string, room: number): string {
  if (bytes(text) <= room) return text;
  let end = Math.min(text.length, Math.floor(room));
  while (bytes(text.slice(0, end)) > room) end = Math.floor(end * 0.9);
  // Not in the middle of a character that is stored as two.
  if (/[\uD800-\uDBFF]/.test(text.charAt(end - 1))) end -= 1;
  const start = text.slice(0, end);
  const space = Math.max(start.lastIndexOf(" "), start.lastIndexOf("\n"));
  return space > start.length * 0.8 ? start.slice(0, space) : start;
}

/** As many bytes for each part that all of them fit in `room`; a short one leaves its rest to the long ones. */
function levelFor(sizes: readonly number[], room: number): number {
  let left = room;
  const sorted = [...sizes].sort((a, b) => a - b);
  for (const [place, size] of sorted.entries()) {
    const level = left / (sorted.length - place);
    if (size > level) return Math.floor(level);
    left -= size;
  }
  return Number.POSITIVE_INFINITY;
}

/** Where the whole answer is kept. A very long one is kept up to a limit. */
export interface SavedAnswer {
  readonly path: string;
  readonly isWhole: boolean;
}

/** The parts of an answer in `room` bytes. `saved` says where the whole of it is, when it could be saved. */
export function shortenAnswer(whole: string, room: number, saved: SavedAnswer | undefined): string {
  const parts = whole.split(BETWEEN);
  const more = (line: number): string =>
    saved === undefined ? "\n[… cut here]" : `\n[… cut here, goes on in line ${line} of the file]`;
  const noteBytes = bytes(more(1_000_000)) + bytes(BETWEEN);
  const level = Math.max(
    LEAST_BYTES,
    levelFor(
      parts.map((part) => bytes(part) + noteBytes),
      room,
    ) - noteBytes,
  );
  const shown: string[] = [];
  let line = 1;
  let used = 0;
  for (const part of parts) {
    const isLong = bytes(part) > level;
    const start = isLong ? startOf(part, level) : part;
    const text = isLong ? start + more(line + start.split("\n").length - 1) : part;
    used += bytes(text) + bytes(BETWEEN);
    if (used > room && shown.length > 0) break;
    shown.push(text);
    line += part.split("\n").length + 1;
  }
  const notShown = parts.length - shown.length;
  const note =
    `[The answers of this team are too long to show whole: ${whole.length} characters. ` +
    (notShown > 0 ? `${notShown} of them are not shown at all. ` : "") +
    (saved === undefined
      ? "They could not be saved, so what is cut here is lost; say so. "
      : `${saved.isWhole ? "All of them stand whole in" : "They were too long to save whole; their first part stands in"} ${saved.path}: read there what you need. `) +
    "The team has done its work: do not start it again for this.]";
  return [note, ...shown].join(BETWEEN);
}

/** The parts that did not go well stay in a long list; of the others a few. */
function shortList(
  list: JsonValue | undefined,
  isGood: (one: JsonObject) => boolean,
): JsonValue | undefined {
  if (!Array.isArray(list) || list.length <= LISTED) return list;
  const [bad, good] = [false, true].map((well) =>
    list.filter((one) => (!isObject(one) || isGood(one)) === well),
  ) as [JsonValue[], JsonValue[]];
  return [...bad, ...good].slice(0, LISTED);
}

/**
 * `result` with an answer that fits in `room` bytes. A result that fits is given back as it is. `save` keeps the whole
 * answer where the model can read it, and says where; undefined when it could not.
 */
export async function fitTeamResult(
  result: JsonValue,
  room: number,
  save: (whole: string) => Promise<SavedAnswer | undefined>,
): Promise<JsonValue> {
  if (!isObject(result)) return result;
  if (bytes(JSON.stringify(result)) <= room) return result;
  const given = ownField(result, "mergedArtifact");
  const answer = typeof given === "string" ? given : "";
  const lists: { [name: string]: JsonValue } = {};
  const put = (name: string, value: JsonValue | undefined): void => {
    if (value !== undefined) lists[name] = value;
  };
  for (const [name, value] of Object.entries(result)) {
    if (typeof value !== "string" || name === "mergedArtifact" || bytes(value) <= SAID_BYTES)
      continue;
    // Its last words say what to do about it.
    lists[name] =
      `${startOf(value, SAID_BYTES * 0.8)} [… more of the same …] ${value.slice(-SAID_BYTES * 0.2)}`;
  }
  put(
    "criterionChecks",
    shortList(ownField(result, "criterionChecks"), (one) => ownField(one, "satisfied") === true),
  );
  const members = ownField(result, "completedMemberResults");
  put(
    "completedMemberResults",
    shortList(members, (one) => ownField(one, "status") === "succeeded"),
  );
  const failed = (Array.isArray(members) ? members : []).flatMap((one) =>
    isObject(one) && ownField(one, "status") === "failed"
      ? [String(ownField(one, "subtaskId"))]
      : [],
  );
  // The list names the first of them with what is known; every one is named here.
  if (failed.length > LISTED) lists["failedSubtaskIds"] = startOf(failed.join(", "), room / 4);
  for (const name of ["admission", "roleFormation"]) {
    const object = ownField(result, name);
    if (isObject(object))
      lists[name] = Object.fromEntries(
        Object.entries(object).map(([key, value]) => [
          key,
          Array.isArray(value) ? value.slice(0, LISTED) : value,
        ]),
      );
  }
  const mesh = ownField(result, "mesh");
  if (isObject(mesh) && isObject(ownField(mesh, "stats")))
    lists["mesh"] = { stats: ownField(mesh, "stats")! };
  const short: JsonObject = { ...result, ...lists };
  // In JSON a line break or a quote takes two bytes.
  const rest = bytes(JSON.stringify({ ...short, mergedArtifact: "" }));
  const inJson = bytes(JSON.stringify(answer)) / Math.max(1, bytes(answer));
  const forAnswer = Math.floor(Math.max(room / 2, room - rest) / inJson);
  if (bytes(answer) <= forAnswer) return short;
  return { ...short, mergedArtifact: shortenAnswer(answer, forAnswer, await save(answer)) };
}
