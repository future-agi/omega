// Visitors of `omega dev --tunnel`: one concern. The tunnel program asks over loopback and with this server's own host name, as a
// request from this machine does, and an Origin or a forwarding header is only the sender's word. So the tunnel gets a door of its
// own, a second listener (http/server.ts `visitorDoor`, started for VISITOR_DOOR), and a request is a visitor's because it came in there. All visitors hold
// the same Studio key, so what they get is a fixed list: they look at the project's agents and runs, and change or start nothing.
// The list names what is open. Every other request is refused before any of it is read, a route added later too.

import { AsyncLocalStorage } from "node:async_hooks";
import { realpathSync } from "node:fs";
import { homedir } from "node:os";
import path from "node:path";
import {
  StudioProtocolError,
  type StudioEntryLoadError,
  type StudioInfo,
} from "@omega/studio-protocol";
import type { StudioRedactor } from "../http/redaction.js";

/**
 * What passes between `omega dev` and this server without being in a public type: the wish for the door (an own `true` on the start
 * options) and the port it got (on the server handle). The typed form comes with 1.13.0.
 */
export const VISITOR_DOOR: symbol = Symbol.for("omega.studio.visitorDoor");
export const VISITOR_PORT: symbol = Symbol.for("omega.studio.visitorPort");

/** Whether the start asked for the visitors' door. */
export function wantsVisitorDoor(options: object): boolean {
  return (
    Object.hasOwn(options, VISITOR_DOOR) &&
    (options as Readonly<Record<symbol, unknown>>)[VISITOR_DOOR] === true
  );
}

const visit = new AsyncLocalStorage<true>();

/** Handles a request of the visitors' door: whatever it calls can ask `servingVisitor`. */
export function asVisitor<T>(handle: () => T): T {
  return visit.run(true, handle);
}

export function servingVisitor(): boolean {
  return visit.getStore() === true;
}

/** What every other request of a visitor is answered. */
export const VISITOR_REFUSAL = "This is a shared link. It is for looking only.";

/** What a visitor without this server's key is answered: they have neither the project nor its terminal, only who sent the link has. */
export const VISITOR_NO_KEY =
  "This link does not open Studio. Ask the person who sent you this link for a new one.";

/**
 * What is open, as method and path template of Studio's own routes: the page, the agents and their maps, runs, threads and
 * traces. Not here, though they read: a node's code, keys, what a program or a terminal chat said, the keyed store and memory,
 * and the lists a person works with (presets, prompts, prices, datasets, evaluators, experiments, projects, queues, receipts).
 */
export const OPEN_TO_VISITORS: ReadonlySet<string> = new Set([
  "GET /",
  "GET /index.html",
  "GET /assets/{file}",
  "GET /docs",
  "GET /studio/v1/openapi.json",
  "GET /studio/v1/info",
  "GET /studio/v1/entries",
  "GET /studio/v1/entries/{entryId}",
  "GET /studio/v1/entries/{entryId}/graph",
  "GET /studio/v1/entries/{entryId}/subgraphs",
  "GET /studio/v1/entries/{entryId}/subgraphs/{namespace}",
  "GET /studio/v1/entries/{entryId}/handoffs",
  "GET /studio/v1/entries/{entryId}/schemas",
  "GET /studio/v1/runs",
  "GET /studio/v1/runs/stats",
  "GET /studio/v1/runs/analytics",
  "GET /studio/v1/runs/{runId}",
  "GET /studio/v1/runs/{runId}/calls",
  "GET /studio/v1/runs/{runId}/checkpoints",
  "GET /studio/v1/runs/{runId}/checkpoints/{checkpointId}",
  "GET /studio/v1/runs/{runId}/drift",
  "GET /studio/v1/runs/{runId}/files/{index}",
  "GET /studio/v1/runs/{runId}/state",
  "GET /studio/v1/runs/{runId}/stream",
  "GET /studio/v1/runs/{runId}/totals",
  "GET /studio/v1/runs/{runId}/trace",
  "GET /studio/v1/runs/{runId}/trace-tree",
  "GET /studio/v1/threads",
  // It counts and changes nothing; the page asks it when a run is opened.
  "POST /studio/v1/threads/count",
  "GET /studio/v1/threads/{threadId}",
  "GET /studio/v1/threads/{threadId}/chat",
  "GET /studio/v1/threads/{threadId}/checkpoints/{checkpointId}/subgraphs",
  "GET /studio/v1/threads/{threadId}/history",
  "GET /studio/v1/threads/{threadId}/runs",
  "GET /studio/v1/threads/{threadId}/state",
  "GET /studio/v1/threads/{threadId}/stream",
  "GET /studio/v1/threads/{threadId}/totals",
  "GET /studio/v1/interrupts",
  "GET /studio/v1/interrupts/stream",
  "GET /studio/v1/interrupts/{interruptId}",
  "GET /studio/v1/changes/stream",
  // A run somebody shared, by its own link: it asks for no key.
  "GET /studio/v1/shared/{token}",
]);

/** Open beside Studio's own routes: whether usage data is sent, which the page asks at its start. */
const OPEN_PATHS: ReadonlySet<string> = new Set(["GET /api/telemetry/status"]);

/** Parameters of open routes that ask for more than looking: the saved terminal chats, and a stop when the reader leaves. */
const CLOSED_PARAMETERS: readonly string[] = ["include", "cancelOnDisconnect"];

/**
 * Refuses a visitor's request that the list does not name, before the key is looked at or a byte of the body is read; does
 * nothing for a request at the server's own door. `route` is the route that would answer it.
 */
export function assertOpenToVisitors(
  method: string,
  url: URL | undefined,
  route: { readonly method: string; readonly path: string } | undefined,
): void {
  if (!servingVisitor()) return;
  const open =
    url !== undefined &&
    (route === undefined
      ? OPEN_PATHS.has(`${method} ${url.pathname}`)
      : route.method === method && OPEN_TO_VISITORS.has(`${route.method} ${route.path}`));
  if (!open || CLOSED_PARAMETERS.some((name) => url.searchParams.has(name)))
    throw new StudioProtocolError("host_forbidden", VISITOR_REFUSAL, 403);
}

/** What a visitor's page needs to know that the server can do: that it has runs and shows them, not what changes something. */
const OPEN_CAPABILITIES: ReadonlySet<string> = new Set([
  "entries",
  "graph",
  "handoffs",
  "xray",
  "schemas",
  "runs",
  "events",
  "threads",
  "stream-resume",
  "token-auth",
  "openapi",
  "docs",
  "ui",
  "drift",
  "chat",
  "stream-modes",
  "interrupts",
  "run-totals",
  "run-analytics",
  "thread-totals",
  "trace",
  "content-lane-off",
]);

/** `sharedLink` tells the page that it is a visitor's; it joins StudioInfo with the typed form in 1.13.0. */
type VisitorInfo = StudioInfo & { readonly sharedLink: true };

/** The server's information as a visitor gets it: without places on this machine, the worker, or what a visitor cannot do. */
export function visitorInfo(info: StudioInfo): VisitorInfo {
  const { found: _found, skipped: _skipped, python: _python, ...project } = info.project;
  const { retention: _retention, ...store } = info.store;
  return {
    ...info,
    project,
    capabilities: info.capabilities.filter((name) => OPEN_CAPABILITIES.has(name)),
    store: { ...store, location: null, deletesRuns: false },
    worker: null,
    sharedLink: true,
  };
}

/**
 * The mask of a visitor's answers: the server's own, and then the project's folder reads as "." and the home folder as "~". An error
 * of the project's own code names the files it was at, and a visitor learns no place on this machine from it.
 */
export function withoutPlaces(redact: StudioRedactor, root: string): StudioRedactor {
  const shown = new Map<string, string>();
  for (const [place, name] of [
    [homedir(), "~"],
    [root, "."],
  ] as const) {
    const full = path.resolve(place);
    let real = full;
    try {
      real = realpathSync(full);
    } catch {
      // It is not there: only the name it was given can show up.
    }
    for (const form of [full, real])
      if (form !== path.parse(form).root) {
        shown.set(form, name);
        shown.set(form.replaceAll("\\", "/"), name);
      }
  }
  if (shown.size === 0) return redact;
  // The longer one first: the project is often inside the home folder.
  const forms = [...shown.keys()].sort((a, b) => b.length - a.length);
  const places = new RegExp(
    `(?<![\\w.-])(?:${forms.map((form) => form.replace(/[\\^$.*+?()[\]{}|]/g, "\\$&")).join("|")})(?![\\w-]|\\.\\w)`,
    "g",
  );
  const hide = (text: string) => text.replace(places, (place) => shown.get(place)!);
  const { ordinary, clippedPrefix } = redact;
  return Object.assign((text: string) => hide(redact(text)), {
    ...(ordinary === undefined ? {} : { ordinary: (text: string) => hide(ordinary(text)) }),
    ...(clippedPrefix === undefined
      ? {}
      : { clippedPrefix: (text: string) => hide(clippedPrefix(text)) }),
  });
}

/** Why an agent did not load, as the asker may read it: the reason can hold a path or a line of the project's own error. */
export function shownLoadError(error: StudioEntryLoadError): StudioEntryLoadError {
  return servingVisitor()
    ? { code: error.code, message: "This agent did not load.", hint: null }
    : { ...error };
}
