// @vitest-environment jsdom
// Another person signs in on an open page, after the key of the one before was refused: every view starts anew, and what the page
// holds in memory is not theirs. The same person finds everything as it was, and so does everybody under omega dev, which names nobody.
import type { StudioInfo } from "@omega/studio-protocol/client";
import { act, useState } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, expect, it, vi } from "vitest";
import { recalledInputs, rememberInput } from "../input/recall.js";
import { draftWords, useKept } from "../interrupts/kept-drafts.js";
import { keepHome, keptHome } from "../home/home-memory.js";
import { isSendRejection } from "../home/start-conversation.js";
import { type Navigate, useRoute } from "../router/useRoute.js";
import { onAccountChange, personKey } from "./account.js";
import { ConnectionProvider, useConnection } from "./ConnectionProvider.js";
import {
  ANSWER_WAIT_MS,
  KEY_NOT_ANSWERED,
  SOMEBODY_ELSE,
  SOMEBODY_ELSE_SINCE,
  StudioConnection,
} from "./connection.js";
import { startsAnewFromCache, tabKeyMarks } from "./key-links.js";
import { activeProject, onProjectChange } from "./project-scope.js";

const host = document.createElement("div");
let root: Root;
let caller: StudioInfo["caller"];
let refused: boolean;
let connection: StudioConnection;
/** What the views of the person who is on the page hold. */
let own: StudioConnection;
let navigate: Navigate;
/** Held back by a test: the answer about a key, and the one to any other request. */
let slowKey: Promise<void> | undefined;
let slowAnswer: Promise<void> | undefined;
/** Each request as "<key> <path>". */
let sent: string[];

/** A view with a box of its own, and an answer to a question that the page keeps. */
function View() {
  const [text, setText] = useState("");
  const [answer, setAnswer] = useKept("question", "text", () => "");
  own = useConnection().connection;
  [, navigate] = useRoute();
  return (
    <>
      <input value={text} onChange={() => undefined} onClick={() => setText("typed")} />
      <textarea value={answer} onChange={() => undefined} onClick={() => setAnswer("answered")} />
    </>
  );
}
const shown = () => [host.querySelector("input")?.value, host.querySelector("textarea")?.value];

beforeEach(async () => {
  refused = false;
  slowKey = slowAnswer = undefined;
  sent = [];
  window.localStorage.clear();
  vi.stubGlobal("IS_REACT_ACT_ENVIRONMENT", true);
  vi.stubGlobal(
    "fetch",
    vi.fn(async (input: string, init?: RequestInit) => {
      const path = new URL(input).pathname.replace("/studio/v1/", "");
      const key = (new Headers(init?.headers).get("authorization") ?? "").replace("Bearer ", "");
      sent.push(`${key} ${path}`);
      await (path === "info" ? slowKey : slowAnswer);
      if (path !== "info") return Response.json({ entries: [] });
      return refused
        ? Response.json(
            {
              error: {
                code: "unauthorized",
                message: "no valid bearer token for this agent server",
              },
            },
            { status: 401 },
          )
        : Response.json({
            protocol: "studio-protocol/1.0",
            supported: ["1.0"],
            project: { name: "Shop", source: "manifest" },
            server: { name: "omega serve", version: "1" },
            ...(caller === undefined ? {} : { caller }),
          });
    }),
  );
  document.body.append(host);
  root = createRoot(host);
});
afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.unstubAllGlobals();
});

const person = (id: string): StudioInfo["caller"] => ({ kind: "user", id, name: "Kim" });
async function open(first: StudioInfo["caller"]): Promise<void> {
  caller = first;
  connection = new StudioConnection(window.location.origin, "first");
  await act(async () =>
    root.render(
      <ConnectionProvider connection={connection}>
        <View />
      </ConnectionProvider>,
    ),
  );
  await vi.waitFor(() => expect(connection.gate.kind).toBe("ready"));
  await act(async () => {
    host.querySelector("input")!.click();
    host.querySelector("textarea")!.click();
  });
  rememberInput("router", "asked");
  expect(shown()).toEqual(["typed", "answered"]);
}
async function signIn(next: StudioInfo["caller"], key: string): Promise<void> {
  refused = true;
  await act(async () => {
    await connection.probe();
  });
  expect(connection.gate.kind).not.toBe("ready");
  // While the card asks for a key it is still the page of the one before.
  expect(shown()).toEqual(expect.arrayContaining([expect.any(String)]));
  refused = false;
  caller = next;
  await act(async () => {
    await connection.useKey(key);
  });
  expect(connection.gate.kind).toBe("ready");
}

it("gives another person a page of their own, and the first one theirs back", async () => {
  await open(person("ada"));
  await signIn(person("ben"), "second");
  expect(shown()).toEqual(["", ""]);
  expect(draftWords("question")).toBeUndefined();
  expect(recalledInputs("router")).toEqual([]);
  rememberInput("router", "Ben asked");
  await signIn(person("ada"), "first");
  // The box was closed; the answer and what was asked before are there again.
  expect(shown()).toEqual(["", "answered"]);
  expect(recalledInputs("router")).toEqual(["asked"]);
});

it("has the next person and the project in place before the account is told and before anything goes on", async () => {
  await open(person("ada"));
  const before = activeProject().id;
  const heard: string[] = [];
  const note = (what: string) => () =>
    void heard.push(
      `${what}: ${personKey().includes("ben") ? "ben" : "ada"}, ${activeProject().id === before ? "as before" : "anew"}`,
    );
  const ends = [
    onProjectChange(note("project")),
    onAccountChange(note("account")),
    connection.subscribeIdentity(note("client")),
  ];
  // The next person's link on a page that is signed in: the page is ready all the time.
  caller = person("ben");
  await act(async () => {
    await connection.useKey("second");
  });
  for (const end of ends) end();
  expect(heard).toEqual([
    "account: ada, as before",
    "client: ada, as before",
    "project: ben, anew",
    "account: ben, anew",
    "client: ben, anew",
  ]);
  // The same person with another key is no answer anew: what was chosen on this page holds.
  const theirs = activeProject().id;
  await act(async () => {
    await connection.useKey("third");
  });
  expect(activeProject().id).toBe(theirs);
});

it.each([
  ["the same person with another key", person("cleo"), person("cleo")],
  ["a server that names nobody", undefined, undefined],
])("leaves the page as it is for %s", async (_, first, next) => {
  await open(first);
  await signIn(next, "second");
  expect(shown()).toEqual(["typed", "answered"]);
  expect(recalledInputs("router")).toEqual(["asked"]);
  expect(connection.people).toBe(0);
});

const held = () => {
  let go = (): void => undefined;
  const until = new Promise<void>((resolve) => {
    go = resolve;
  });
  return { until, go };
};
const failed = (request: Promise<unknown>) =>
  request.then(
    () => "sent",
    (error: Error) => error,
  );

it("ends what one person began when another one signs in: nothing more is sent, no answer is given, nothing moves", async () => {
  await open(person("ada"));
  window.location.hash = "#/e/router";
  const [ada, go, api] = [own, navigate, own.api];
  keepHome(ada, ada.epoch, { entries: [], schemas: { ids: "", list: [] } });
  const slow = held();
  slowAnswer = slow.until;
  const late = failed(ada.call((client) => client.entries()));
  const raw = failed(api.entries());
  // The key of a link takes over with no refusal in between: the page is ready before and after.
  caller = person("ben");
  await act(async () => {
    await connection.useKey("second");
  });
  expect(shown()).toEqual(["", ""]);
  expect(own).not.toBe(ada);
  slow.go();
  slowAnswer = undefined;
  for (const answer of [await late, await raw]) {
    expect((answer as Error).message).toBe(SOMEBODY_ELSE_SINCE);
    // The server may have done it: for Home that is not a send that was turned down.
    expect(isSendRejection(answer)).toBe(false);
  }
  sent = [];
  const steps = [
    () => ada.call((client) => client.entries()),
    () => ada.api.entries(),
    () => api.entries(),
    () => ada.fetchText("/studio/v1/ui.js"),
    () => ada.requestJson("/studio/v1/telemetry"),
  ];
  for (const step of steps) {
    const answer = await failed(step());
    expect((answer as Error).message).toBe(SOMEBODY_ELSE);
    expect(isSendRejection(answer)).toBe(true);
  }
  expect(sent).toEqual([]);
  // One object for a view that compares it at each render.
  expect(ada.api).toBe(ada.api);
  go({ kind: "thread", threadId: "of-ada", runId: undefined, xray: 0 });
  expect(window.location.hash).toBe("#/e/router");
  navigate({ kind: "thread", threadId: "of-ben", runId: undefined, xray: 0 });
  expect(window.location.hash).toContain("of-ben");
  expect(keptHome(own, own.epoch)).toBeUndefined();
  await own.call((client) => client.entries());
  expect(sent).toEqual(["second entries"]);
});

it.each([
  ["somebody else's", person("ben"), false, [], SOMEBODY_ELSE],
  ["the same person's", person("ada"), false, ["second entries"], "sent"],
  ["refused", person("ada"), true, ["first entries"], "sent"],
])(
  "holds a request back until the server has said whose the other key is: %s",
  async (_, next, no, goes, words) => {
    await open(person("ada"));
    const slow = held();
    slowKey = slow.until;
    caller = next;
    refused = no;
    const asking = connection.useKey("second");
    sent = [];
    const waits = failed(own.call((client) => client.entries()));
    await Promise.resolve();
    expect(sent).toEqual([]);
    // A refused key gives the page back to the one it had, which is asked about again.
    slowKey = undefined;
    await act(async () => {
      slow.go();
      await Promise.resolve();
      if (no) await vi.waitFor(() => expect(sent).toContain("second info")).catch(() => undefined);
      refused = false;
      await asking;
    });
    const answer = await waits;
    expect(answer instanceof Error ? answer.message : answer).toBe(words);
    expect(sent.filter((line) => line.endsWith("entries"))).toEqual(goes);
  },
);

it("does not wait for ever for a server that does not say whose the other key is", async () => {
  await open(person("ada"));
  slowKey = held().until;
  vi.useFakeTimers();
  try {
    void connection.useKey("second");
    sent = [];
    const waits = failed(own.call((client) => client.entries()));
    await vi.advanceTimersByTimeAsync(ANSWER_WAIT_MS);
    expect(((await waits) as Error).message).toBe(KEY_NOT_ANSWERED);
    expect(sent).toEqual([]);
  } finally {
    vi.useRealTimers();
  }
});

it("loads a page anew that comes out of the browser's cache once the tab's key has changed", () => {
  const held = () => {
    const kept = new Map<string, string>();
    return {
      kept,
      getItem: (key: string) => kept.get(key) ?? null,
      setItem: (key: string, value: string) => void kept.set(key, value),
      removeItem: (key: string) => void kept.delete(key),
    };
  };
  const tab = held(),
    shared = held(),
    style = { visibility: "" },
    dropOwnKey = vi.fn(),
    reload = vi.fn();
  const first = tabKeyMarks(tab, shared);
  const comes = (persisted: boolean) =>
    startsAnewFromCache(persisted, first, { root: { style }, dropOwnKey, reload });
  // The next page of the same tab, and one of another tab, before any key has changed.
  const second = tabKeyMarks(tab, shared),
    elsewhere = tabKeyMarks(held(), shared);
  expect(comes(true)).toBe(false);
  elsewhere.moved();
  expect(comes(true)).toBe(false);
  second.moved();
  expect(second.movedSince()).toBe(false);
  expect([comes(false), reload.mock.calls.length, style.visibility]).toEqual([false, 0, ""]);
  expect(dropOwnKey).not.toHaveBeenCalled();
  expect([comes(true), reload.mock.calls.length, style.visibility]).toEqual([true, 1, "hidden"]);
  // Before the load, which would take the old key out of the slot again.
  expect(dropOwnKey.mock.invocationCallOrder[0]).toBeLessThan(reload.mock.invocationCallOrder[0]!);
  // A page that changed the key itself has the new one: it stays.
  first.moved();
  expect(comes(true)).toBe(false);
  // A framed page has no slot, and a browser may refuse its storage: nothing is marked, nothing is loaded anew.
  const framed = tabKeyMarks(undefined, shared);
  framed.moved();
  expect(framed.movedSince()).toBe(false);
  const off = () => {
    throw new Error("off");
  };
  const refused = tabKeyMarks({ getItem: off, setItem: off, removeItem: off }, shared);
  refused.moved();
  expect(refused.movedSince()).toBe(false);
});
