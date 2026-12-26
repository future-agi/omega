/**
 * The conversations of the `omega web` page, in the memory of the running server and nowhere else: they end with it.
 *
 * A conversation belongs to the server, not to one browser connection. The page follows it: a reload, a second tab or a
 * browser that was closed first gets everything a person saw so far, then what comes. So an answer goes on when the page
 * goes away; it ends by itself, by Stop, or with the server. The page's key is checked before these routes
 * (`webSessionGate` in web-command.ts), and a login reaches its own conversations only: the number of another login's
 * conversation opens an empty one.
 *
 * `POST /api/chat` and `POST /api/chat/stream` are not used here. They stay the way for scripts, and there a caller who
 * hangs up still stops the model call.
 */
import type { IncomingMessage, ServerResponse } from "node:http";
import type { Message } from "@omega/core";
import { ownField, regExpTester } from "./own-fields.js";
import { WEB_PICTURE_MAX } from "./web-page-picture.js";
import { endsAlone, tellFault } from "./web-request.js";
import { WEB_STOPPING } from "./web-turns.js";

/** An answer that a check refused, and the line that says what was found. */
export interface WebRefusedAnswer {
  readonly answer: string;
  readonly note: string;
}

/** One question and what came of it, as the page draws it. Text only: the page never reads it as HTML. */
export interface WebTurnView {
  readonly you: string;
  readonly hasImage?: true;
  /** The finished answers before this one that a check refused: what was shown is never taken away. */
  earlier?: readonly WebRefusedAnswer[];
  answer: string;
  /** Lines below the answer: what a check found, what was not done and why. Not part of what the model reads later. */
  notes: string[];
  state: "running" | "done" | "stopped" | "failed";
  /** The answer is finished and kept back until a check has judged it. */
  isChecking?: true;
  /** The small print of a finished answer, such as its tokens. */
  meta?: string;
}

/** What one turn of the runtime gives back. */
export interface WebTurnResult {
  readonly answer: string;
  readonly notes: readonly string[];
  readonly meta?: string;
}

/** What this file needs to know of a login: the name that one of its conversations has among all of them. */
export interface WebConversationLogin {
  readonly nameOf: (id: string) => string;
}

export interface WebTurnRequest<Login = unknown> {
  /** The name of the conversation, for the runtime. */
  readonly id: string;
  readonly message: string;
  readonly image: unknown;
  readonly history: readonly Message[];
  readonly signal: AbortSignal;
  /** Whose question it is. */
  readonly login: Login;
  /** The answer so far, whole: a draft that was taken back is gone from it. */
  readonly onAnswer: (answer: string) => void;
  /** A line that the person has to see below the answer, however the turn ends. */
  readonly onNote: (line: string) => void;
  /** A finished answer that a check refused. The agent goes on, and the text begins again. */
  readonly onRefused: (refused: WebRefusedAnswer) => void;
  /** The refused answers that were shown, for what the model reads later. */
  readonly onShown: (rows: readonly Message[]) => void;
  /** The finished answer is being checked, or no longer. */
  readonly onChecking: (isChecking: boolean) => void;
}

export interface WebConversationsOptions<Login extends WebConversationLogin> {
  readonly run: (request: WebTurnRequest<Login>) => Promise<WebTurnResult>;
  /** The login behind a request that holds the page's key. */
  readonly loginOf: (req: IncomingMessage) => Login;
  /** Registers work that the stopping server has to wait for or cancel (web-turns.ts). */
  readonly work: () => { readonly signal: AbortSignal; readonly end: () => void };
  /** What a failed turn says to the person, masked and short. */
  readonly failure: (error: unknown) => string;
  /** Whether the login of a request still holds. A page that follows a conversation is asked again and again. */
  readonly isSignedIn: (req: IncomingMessage) => boolean;
  /** How often a quiet connection says that it is still there, in ms. */
  readonly pingMs?: number;
}

export interface WebConversations {
  /** Answers a request to `/api/conversation…`. False: the request is for another route. */
  answer(req: IncomingMessage, url: URL, res: ServerResponse): boolean;
  /** The server stops: every following page is let go once it has the end of its running answer. */
  end(): void;
  /** The login changed: every page that follows with an ended one is let go at once. */
  recheck(): void;
}

interface Conversation {
  readonly history: Message[];
  readonly turns: WebTurnView[];
  /** The open pages, each with the request it follows with. */
  readonly followers: Map<ServerResponse, IncomingMessage>;
  running: AbortController | undefined;
}

/** The ids come from the page, so they are bounded in form and in number. */
const isId = regExpTester(/^[A-Za-z0-9_-]{8,80}$/);
export const WEB_CONVERSATIONS_MAX = 200;
const FOLLOWERS_MAX = 20;
/** The characters of a message without its picture, as for `/api/chat`. */
const TEXT_MAX = 200_000;
const BODY_MAX = TEXT_MAX + WEB_PICTURE_MAX;
const TOO_LONG = `the message is too long: its text can have ${TEXT_MAX.toLocaleString("en-US")} characters, and a picture with it about ${((WEB_PICTURE_MAX * 0.7) / 1_000_000).toFixed(1)} MB`;
/** A body that is longer still is not read to its end. */
const BODY_READ_MAX = 40_000_000;
/** A quiet stream says so now and then, or a proxy between drops it. */
const PING_MS = 20_000;

const STOPPED = "You stopped this answer.";
const STOPPED_UNCHECKED = "You stopped this answer before it was checked.";

export function createWebConversations<Login extends WebConversationLogin>(
  options: WebConversationsOptions<Login>,
): WebConversations {
  const all = new Map<string, Conversation>();
  let isEnding = false;

  const open = (id: string): Conversation => {
    const known = all.get(id);
    if (known !== undefined) {
      // Last used, last dropped.
      all.delete(id);
      all.set(id, known);
      return known;
    }
    if (all.size >= WEB_CONVERSATIONS_MAX) {
      for (const [old, { running, followers }] of all) {
        if (running !== undefined || followers.size > 0) continue;
        all.delete(old);
        break;
      }
    }
    const made: Conversation = {
      history: [],
      turns: [],
      followers: new Map(),
      running: undefined,
    };
    all.set(id, made);
    return made;
  };

  const tell = (conversation: Conversation, event: object): void => {
    for (const res of conversation.followers.keys())
      res.write(`data: ${JSON.stringify(event)}\n\n`);
  };

  /** Ends the connection of one page. It gets nothing after this. */
  const letGo = ({ followers }: Conversation, res: ServerResponse): void => {
    followers.delete(res);
    const { socket } = res;
    // A kept-alive connection would hold the server open.
    res.end(() => socket?.destroySoon());
  };

  /** Runs one turn. It belongs to the conversation: no page has to stay for it. */
  const begin = async (
    id: string,
    conversation: Conversation,
    message: string,
    image: unknown,
    login: Login,
  ): Promise<void> => {
    const at = conversation.turns.length;
    const turn: WebTurnView = {
      you: message,
      ...(typeof image === "string" && image.length > 0 ? { hasImage: true as const } : {}),
      answer: "",
      notes: [],
      state: "running",
    };
    conversation.turns.push(turn);
    const stop = new AbortController();
    conversation.running = stop;
    const work = options.work();
    const onServerStop = (): void => stop.abort();
    work.signal.addEventListener("abort", onServerStop, { once: true });
    if (work.signal.aborted) stop.abort();
    tell(conversation, { at, turn });
    let mark: string | undefined;
    const notes: string[] = [];
    const shown: Message[] = [];
    try {
      const result = await options.run({
        id,
        message,
        image,
        history: [...conversation.history],
        signal: stop.signal,
        login,
        onNote: (line) => notes.push(line),
        onShown: (rows) => shown.push(...rows),
        onChecking: (isChecking) => {
          if (stop.signal.aborted) return;
          if (isChecking) turn.isChecking = true;
          else delete turn.isChecking;
          tell(conversation, { at, turn });
        },
        onRefused: (refused) => {
          stop.signal.throwIfAborted(); // what the page does not show, the model is not told either
          turn.earlier = [...(turn.earlier ?? []), refused];
          turn.answer = "";
          tell(conversation, { at, turn });
        },
        onAnswer: (answer) => {
          if (stop.signal.aborted || answer === turn.answer) return;
          const delta = answer.startsWith(turn.answer)
            ? answer.slice(turn.answer.length)
            : undefined;
          turn.answer = answer;
          tell(conversation, delta === undefined ? { at, turn } : { at, delta });
        },
      });
      stop.signal.throwIfAborted();
      turn.answer = result.answer;
      turn.notes = [...result.notes, ...notes];
      if (result.meta !== undefined) turn.meta = result.meta;
      turn.state = "done";
    } catch (error) {
      if (work.signal.aborted) {
        turn.state = "failed";
        turn.notes = [...notes, WEB_STOPPING];
        mark = "[this answer was cut off: omega web stopped]";
      } else if (stop.signal.aborted) {
        turn.state = "stopped";
        turn.notes = [...notes, turn.isChecking === true ? STOPPED_UNCHECKED : STOPPED];
        mark = "[the person stopped this answer before it was finished]";
      } else {
        turn.state = "failed";
        turn.notes = [...notes, `error: ${options.failure(error)}`];
        mark = "[this answer failed before it was finished]";
      }
    } finally {
      work.signal.removeEventListener("abort", onServerStop);
      // What the page shows, the model knows too.
      conversation.history.push({ role: "user", content: message }, ...shown, {
        role: "assistant",
        content: mark === undefined ? turn.answer : `${turn.answer}\n\n${mark}`.trimStart(),
      });
      conversation.running = undefined;
      delete turn.isChecking;
      tell(conversation, { at, turn });
      if (isEnding) for (const res of conversation.followers.keys()) letGo(conversation, res);
      work.end();
    }
  };

  const follow = (conversation: Conversation, req: IncomingMessage, res: ServerResponse): void => {
    if (conversation.followers.size >= FOLLOWERS_MAX) {
      send(res, 429, { error: "this conversation is open in too many tabs" });
      return;
    }
    res.writeHead(200, {
      "content-type": "text/event-stream",
      "cache-control": "no-store",
      connection: "keep-alive",
    });
    res.write(`data: ${JSON.stringify({ turns: conversation.turns })}\n\n`);
    if (isEnding && conversation.running === undefined) return letGo(conversation, res);
    conversation.followers.set(res, req);
    const ping = setInterval(() => {
      if (!conversation.followers.has(res)) return;
      if (options.isSignedIn(req)) res.write(": still here\n\n");
      else letGo(conversation, res);
    }, options.pingMs ?? PING_MS);
    ping.unref();
    res.on("close", () => {
      clearInterval(ping);
      conversation.followers.delete(res);
    });
  };

  return {
    answer(req, url, res) {
      if (url.pathname !== "/api/conversation" && url.pathname !== "/api/conversation/stop") {
        return false;
      }
      const login = options.loginOf(req);
      if (req.method === "GET" && url.pathname === "/api/conversation") {
        const id = url.searchParams.get("id") ?? "";
        if (!isId(id)) send(res, 400, { error: "a conversation id is needed" });
        else follow(open(login.nameOf(id)), req, res);
        return true;
      }
      if (req.method !== "POST") {
        send(res, 405, { error: "GET follows a conversation, POST writes to it" });
        return true;
      }
      const answered = readJson(req).then((body) => {
        if (body === "too long") {
          send(res, 413, { error: TOO_LONG });
          return;
        }
        const id = ownField(body ?? {}, "id");
        if (body === undefined || typeof id !== "string" || !isId(id)) {
          send(res, 400, { error: "invalid JSON body, or no conversation id" });
          return;
        }
        const name = login.nameOf(id);
        if (url.pathname === "/api/conversation/stop") {
          const running = all.get(name)?.running;
          running?.abort();
          send(res, 202, { stopped: running !== undefined });
          return;
        }
        const message = ownField(body, "message");
        const text = typeof message === "string" ? message.trim() : "";
        if (text.length === 0) {
          send(res, 400, { error: "empty message" });
          return;
        }
        const conversation = open(name);
        if (conversation.running !== undefined) {
          send(res, 409, { error: "an answer is still being written in this conversation" });
          return;
        }
        const at = conversation.turns.length;
        // The turn shows its own failure to the pages. What fails after that ends nothing else.
        begin(name, conversation, text, ownField(body, "image"), login).catch(tellFault);
        send(res, 202, { at });
      });
      endsAlone(res, answered);
      return true;
    },
    end() {
      isEnding = true;
      for (const conversation of all.values())
        if (conversation.running === undefined)
          for (const res of conversation.followers.keys()) letGo(conversation, res);
    },
    recheck() {
      for (const conversation of all.values())
        for (const [res, req] of conversation.followers)
          if (!options.isSignedIn(req)) letGo(conversation, res);
    },
  };
}

function send(res: ServerResponse, status: number, body: object): void {
  res.writeHead(status, { "content-type": "application/json", "cache-control": "no-store" });
  res.end(JSON.stringify(body));
}

/** The body as an object; undefined when it is none. */
async function readJson(req: IncomingMessage): Promise<object | "too long" | undefined> {
  let body = "";
  let length = 0;
  req.setEncoding("utf8"); // a character whose bytes arrive in two parts stays whole
  try {
    for await (const chunk of req) {
      const text = String(chunk);
      length += text.length;
      // Read on without keeping it: a browser tells a dropped connection as a server that is gone.
      if (length <= BODY_MAX) body += text;
      else if (length > BODY_READ_MAX) break;
    }
    if (length > BODY_MAX) return "too long";
    const parsed: unknown = JSON.parse(body);
    if (parsed === null || typeof parsed !== "object" || Array.isArray(parsed)) return undefined;
    const picture = ownField(parsed, "image");
    const pictureLength = typeof picture === "string" ? picture.length : 0;
    return pictureLength > WEB_PICTURE_MAX || length - pictureLength > TEXT_MAX
      ? "too long"
      : parsed;
  } catch {
    return undefined;
  }
}
