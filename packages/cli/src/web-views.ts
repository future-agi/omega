/**
 * What one login of `omega web` has besides others: its own runs, its own sessions and conversations, and the memory
 * without what others asked. One browser is logged in at a time, but the next one can be somebody else's, and neither
 * that person nor the model that answers them may be handed what the person before asked.
 */
import { randomUUID } from "node:crypto";
import type { MemoryRecord, MemoryStore } from "@omega/core";
import { ownField } from "./own-fields.js";

export interface WebView<Run, Session> {
  /** The runs of this login, for the Traces view. */
  readonly runs: Run[];
  /** The sessions of `POST /api/chat`, by the id that the caller sends. */
  readonly sessions: Map<string, Session>;
  /** The name of a session or conversation of this login for the runtime. Two logins that send the same id get two names. */
  readonly nameOf: (id: string) => string;
  /** Whether the Memory view shows this record. What Omega learned for the whole folder is shown; what another login said is not. */
  readonly shows: (record: MemoryRecord) => boolean;
}

export interface WebViews<Run, Session> {
  /** The view of a login. Undefined, a request without one: an empty view that nobody else gets. */
  of(owner: object | undefined): WebView<Run, Session>;
  /** The view that a login has already. Unlike {@link of} it makes none, so a login that asked for nothing stays without one. */
  known(owner: object | undefined): WebView<Run, Session> | undefined;
  /** The memory as this view may show it. */
  memoryFor(view: WebView<Run, Session>): Pick<MemoryStore, "list">;
}

/** Stands before every id of a login that is not the first one. */
const LATER_LOGIN = "omega-web-login-";

export function createWebViews<Run, Session>(memory: MemoryStore): WebViews<Run, Session> {
  // Gone with its login: the gate holds the owners, and lets the oldest of them go.
  const views = new WeakMap<object, WebView<Run, Session>>();
  let hasFirst = false;
  const make = (before: string): WebView<Run, Session> => ({
    runs: [],
    sessions: new Map(),
    nameOf: (id) => `${before}${id}`,
    shows(record) {
      const said = ownField(record, "sessionId");
      if (said === undefined) return true;
      return before === "" ? !said.startsWith(LATER_LOGIN) : said.startsWith(before);
    },
  });
  const makeLater = (): WebView<Run, Session> => make(`${LATER_LOGIN}${randomUUID()}:`);
  return {
    of(owner) {
      if (owner === undefined) return makeLater();
      const known = views.get(owner);
      if (known !== undefined) return known;
      // The first login keeps the ids as they were sent: a server with one login works as it always did.
      const made = hasFirst ? makeLater() : make("");
      hasFirst = true;
      views.set(owner, made);
      return made;
    },
    known: (owner) => (owner === undefined ? undefined : views.get(owner)),
    memoryFor: (view) => ({
      list: async (...which) => (await memory.list(...which)).filter((one) => view.shows(one)),
    }),
  };
}
