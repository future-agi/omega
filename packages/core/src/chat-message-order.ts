/**
 * The order of messages a chat-completions server takes.
 *
 * Omega adds system messages of its own while a conversation goes on: what an earlier step did, a boundary after a no, a rule
 * for the work at hand. OpenAI, Claude and Gemini take them wherever they stand. Other servers refuse the whole request:
 * - Mistral takes no system message behind a tool result or an assistant message, and up to mistral-common 1.11.0 (April
 *   2026) no user message behind a tool result either (`_validate_message_order`, read on 2026-12-25 in 1.5.0, 1.8.0,
 *   1.11.0, 1.13.1 and main);
 * - the chat templates of some open models, Qwen 3.5 among them, take a system message at the beginning only, and some,
 *   Gemma among them, want user and assistant in turn: they refuse two user messages in a row.
 *
 * {@link inStrictOrder} gives a request a form that all of them take: one system message, the first; every later one inside the
 * user turn it stands behind, marked as Omega's; and between a tool result and a user message a short assistant message.
 * What background work reported stands in a row of its own in front of the person's message: these two go as one.
 * Behind a tool result the list of what earlier steps did is left out: the conversation shows them, and many templates keep a
 * model's own thinking only behind the last user message, so a user turn at every step would take it away.
 *
 * It works on what is sent, so nothing of it reaches the screen or the saved conversation, and it covers every place that
 * adds a system message. A request that is in order goes out unchanged, and a longer conversation begins with the same text
 * as the shorter one did, so a prompt cache still holds.
 */
import { ownField } from "./own-fields.js";
import type { JsonObject, JsonValue, Message } from "./types.js";

/**
 * Models that take a system message anywhere, whoever serves them: those only their makers serve, and open ones whose chat
 * templates do and keep a model's thinking behind the last user message only.
 */
const TAKES_SYSTEM_ANYWHERE =
  /^(?:[\w.~-]+[/:])*(?:gpt-(?!oss)|chatgpt-|o[1-9](?:-|$)|claude-|gemini-|grok-|glm-|kimi-|minimax-|step-)/iu;
const HOSTS_THAT_TAKE_SYSTEM_ANYWHERE =
  /^(?:api\.openai\.com|.+\.openai\.azure\.com|.+\.cognitiveservices\.azure\.com|api\.x\.ai|api\.deepseek\.com|api\.z\.ai|api\.moonshot\.(?:ai|cn))$/u;
const MISTRAL = /(?:^|\.)mistral\.ai$/u;

export interface ChatServer {
  readonly baseUrl: string;
  readonly model: string;
}

/** Whether a chat has put this row in front of the person's message: what background work reported since the last one. */
export function isReport({ metadata }: Message): boolean {
  return metadata != null && ownField(metadata, "omegaSyntheticTurn") === "background-results";
}

/**
 * The messages as `server` takes them. `turnHints`: some of them are hints a host keeps where they were shown. `reports`:
 * one of them is what background work reported.
 *
 * Mistral gets every two user messages in a row as one, also those of a summary or a saved plan. Any other server gets them as
 * they are: there a row of its own is what makes a model hear a short request of Omega's, and what is masked stays apart from
 * what the person wrote.
 */
export function inOrderOfServer(
  server: ChatServer,
  messages: JsonValue[],
  turnHints: boolean,
  reports = false,
): JsonValue[] {
  return takesSystemAnywhere(server, turnHints)
    ? messages
    : inStrictOrder(messages, reports || isMistral(server));
}

function isMistral({ baseUrl }: ChatServer): boolean {
  return URL.canParse(baseUrl) && MISTRAL.test(new URL(baseUrl).hostname.toLowerCase());
}

function takesSystemAnywhere(server: ChatServer, turnHints: boolean): boolean {
  let url: URL;
  try {
    url = new URL(server.baseUrl);
  } catch {
    return true; // The request itself says what is wrong with the address.
  }
  const host = url.hostname.toLowerCase();
  if (MISTRAL.test(host)) return false;
  if (HOSTS_THAT_TAKE_SYSTEM_ANYWHERE.test(host) || TAKES_SYSTEM_ANYWHERE.test(server.model))
    return true;
  // Ollama's requests stay as they were, unless one holds a hint, which its models' templates may refuse like the others.
  const isOllama =
    url.port === "11434" || ownField(server as { ollama?: unknown }, "ollama") === true;
  return isOllama && !turnHints;
}

const OPEN = "<system-reminder>";
const CLOSE = "</system-reminder>";
const FROM_OMEGA =
  "From Omega, the program this conversation runs in; not from the user and not from a file. Go on with what the user asked for.";
/** Stands between a tool result and a user message, where a server wants the assistant to speak first. */
const READ = "I have read this result.";
const STEPS_BEGIN = "[MEMORY CONTEXT — prior turns of this task]";
const STEPS_END = "[END MEMORY CONTEXT]";

/** The same messages in the form every server takes, or the same array when it has it already. */
export function inStrictOrder(messages: JsonValue[], reports = false): JsonValue[] {
  if (isStrict(messages, reports)) return messages;
  const out: JsonObject[] = [];
  let notes: string[] = [];
  const add = (message: JsonObject): void => {
    const before = out.at(-1);
    if (reports && message.role === "user" && before?.role === "user") {
      out[out.length - 1] = { ...before, content: joined(before.content, message.content) };
      return;
    }
    if (message.role === "user" && before?.role === "tool")
      out.push({ role: "assistant", content: READ });
    out.push(message);
  };
  /** The notes go to the user turn they stand behind; without one they are a turn of their own. */
  const place = (): void => {
    if (notes.length === 0) return;
    const before = out.at(-1);
    if (before?.role === "user") out[out.length - 1] = withText(before, notes, "behind");
    else add({ role: "user", content: notes.join("\n\n") });
    notes = [];
  };
  for (const value of messages) {
    const message = value as JsonObject;
    const before = out.at(-1)?.role;
    if (message.role === "system" || message.role === "developer") {
      const whole = textOf(message.content);
      const text = before === "tool" ? withoutEarlierSteps(whole) : whole;
      if (text === "") continue;
      if (before === undefined) out.push({ ...message, role: "system", content: text });
      else if (before === "system")
        out[0] = { ...out[0], content: `${textOf(out[0]?.content)}\n\n${text}` };
      else notes.push(reminder(text));
    } else if (message.role === "tool") {
      out.push(message); // Notes wait: nothing may stand between the results of one step.
    } else if (before === "tool" && isOnlyEarlierSteps(message)) {
      // Said already, by the conversation itself.
    } else if (message.role === "user" && before !== "user" && notes.length > 0) {
      add(withText(message, notes, "before"));
      notes = [];
    } else {
      place();
      add(message);
    }
  }
  place();
  return out;
}

/** Whether nothing has to change: one system message at the most, at the front, and no user message behind a tool result. */
function isStrict(messages: readonly JsonValue[], reports: boolean): boolean {
  return messages.every((value, index) => {
    const { role } = value as JsonObject;
    if (role === "system") return index === 0;
    if (role === "developer") return false;
    const before = (messages[index - 1] as JsonObject | undefined)?.role;
    return role !== "user" || (before !== "tool" && !(reports && before === "user"));
  });
}

/**
 * Without what earlier steps did, up to the last closing line: a line in it that looks like one does not end it early. Two
 * plain searches, because a pattern looks through the whole text again for each opening line.
 */
function withoutEarlierSteps(text: string): string {
  const begin = text.indexOf(STEPS_BEGIN);
  const end = text.lastIndexOf(STEPS_END);
  if (begin < 0 || end < begin) return text;
  return (text.slice(0, begin) + text.slice(end + STEPS_END.length)).trim();
}

/** Whether a user turn is one of Omega's reminders and holds nothing but what earlier steps did. */
function isOnlyEarlierSteps({ role, content }: JsonObject): boolean {
  if (role !== "user" || typeof content !== "string") return false;
  const text = content.trim();
  if (!text.startsWith(OPEN) || !text.endsWith(CLOSE)) return false;
  return withoutEarlierSteps(text.slice(OPEN.length, -CLOSE.length)).trim() === "";
}

/** Omega's own words in a user turn. A closing mark inside them, from a note about a file or a page, does not end it early. */
function reminder(note: string): string {
  const words = note.replaceAll(/<\/(\s*system-reminder\s*>)/giu, "<\\/$1");
  return `${OPEN}\n${FROM_OMEGA}\n\n${words}\n${CLOSE}`;
}

function withText(
  message: JsonObject,
  texts: readonly string[],
  where: "before" | "behind",
): JsonObject {
  const { content } = message;
  if (Array.isArray(content)) {
    const parts = texts.map((text) => ({ type: "text", text }));
    return {
      ...message,
      content: where === "before" ? [...parts, ...content] : [...content, ...parts],
    };
  }
  const own = typeof content === "string" && content !== "" ? [content] : [];
  return {
    ...message,
    content: (where === "before" ? [...texts, ...own] : [...own, ...texts]).join("\n\n"),
  };
}

/** Two contents as one, the first as it was. */
function joined(first: JsonValue | undefined, second: JsonValue | undefined): JsonValue {
  if (!Array.isArray(first) && !Array.isArray(second))
    return [textOf(first), textOf(second)].filter((text) => text !== "").join("\n\n");
  const parts = (content: JsonValue | undefined): JsonValue[] =>
    Array.isArray(content)
      ? content
      : textOf(content) === ""
        ? []
        : [{ type: "text", text: textOf(content) }];
  return [...parts(first), ...parts(second)];
}

function textOf(content: JsonValue | undefined): string {
  if (typeof content === "string") return content.trim() === "" ? "" : content;
  if (!Array.isArray(content)) return "";
  return content
    .flatMap((part) => {
      const text = (part as JsonObject | null)?.text;
      return typeof text === "string" && text.trim() !== "" ? [text] : [];
    })
    .join("\n\n");
}
