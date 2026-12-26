/**
 * The name of a step for a hint about it. The model has the arguments of its calls in the conversation, and every request that
 * holds the hint is paid for: a long call is named by what identifies it, not by all it was given.
 */
import { ownField } from "./own-fields.js";
import type { ToolCall } from "./types.js";

/** A step, or the arguments of one call, up to this length is said in full. */
const LONGEST = 300;
/** So long is what identifies a call at the most, and so many calls of one step are named. */
const LONGEST_NAME = 120;
const MOST_CALLS = 5;

const PATHS = ["path", "filePath", "file_path", "target", "destination"];
const OTHERS = ["url", "query", "pattern", "name", "text", "prompt"];

/** `text`'s first line, cut between two words; empty when its first word is too long. */
function firstWords(text: string): string {
  const line = text
    .trimStart()
    .slice(0, LONGEST_NAME + 1)
    .split("\n", 1)[0]!;
  if (line.length <= LONGEST_NAME) return line.trimEnd();
  const words = line.slice(0, line.search(/\s\S*$/u) + 1).trimEnd();
  return words === "" ? "" : `${words} …`;
}

/** The file a call is about, the first line of its command, or the like. */
function subjectOf(args: unknown): string {
  if (args === null || typeof args !== "object") return "";
  const given = (key: string): string => {
    const value = ownField(args as Record<string, unknown>, key);
    return typeof value === "string" ? value.trim() : "";
  };
  const path = PATHS.map(given).find((value) => value !== "");
  if (path !== undefined) return path.length <= 2 * LONGEST_NAME ? path : "";
  const command = given("command");
  if (command !== "") {
    const words = ownField(args as Record<string, unknown>, "args");
    const more = Array.isArray(words) ? words.filter((word) => typeof word === "string") : [];
    return firstWords([command, ...more].join(" "));
  }
  return firstWords(OTHERS.map(given).find((value) => value !== "") ?? "");
}

/** `full`, the arguments of a call as text, or what identifies the call when they are longer than `most`. */
export function briefArguments(full: string, args: unknown, most = LONGEST): string {
  if (full.length <= most) return full;
  const subject = subjectOf(args);
  return `${subject === "" ? "" : `${subject} `}(${full.length} characters)`;
}

/** `full`, the signature of a step, or a short one for the same calls when it is long. */
export function briefStep(
  full: string,
  calls: readonly ToolCall[],
  argumentsOf: (args: unknown) => string,
): string {
  if (full.length <= LONGEST) return full;
  const names = calls.slice(0, MOST_CALLS).map((call) => {
    const given = argumentsOf(call.arguments);
    const brief = briefArguments(given, call.arguments, LONGEST_NAME);
    return `${call.name}${brief === given ? ":" : " "}${brief}`;
  });
  const left = calls.length - names.length;
  return [...names, ...(left === 0 ? [] : [`${left} more`])].join("|");
}
