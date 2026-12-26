// @vitest-environment jsdom
// What a person typed for an agent and did not send (on its card on Home, in Chat, in the workspace) is in the box the agent
// opens with: Chat's message box, the workspace's message box, the text field of its form, or its JSON box; only for that agent
// and conversation. A box that closes hands back what it still holds, and nothing that was sent.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer as ChatComposer } from "../chat/Composer.js";
import type { SendIdentity } from "../home/send-identity.js";
import { reloadKeepingText, restoreText } from "../app/reload-keeping-text.js";
import { heldText, holdText, useKeyAskedLetsTextGo } from "./carried-text.js";
import { Composer } from "./Composer.js";

const page = vi.hoisted(() => ({
  connection: {} as object,
  identity: { label: "Shop" } as { label: string; project?: string },
}));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => ({ connection: page.connection }),
  useConnection: () => ({ connection: page.connection }),
}));
vi.mock("../home/send-identity.js", () => ({ captureSendIdentity: () => page.identity }));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
const close = () => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
};
afterEach(() => {
  close();
  page.connection = {};
});
const typedOnCard = (entryId: string, words: string, input: unknown = words) =>
  holdText(
    page.connection,
    page.identity as SendIdentity,
    { id: entryId, label: entryId },
    undefined,
    { text: words, input: input as string },
  );
const type = async (id: string, value: string) => {
  const field = host!.querySelector<HTMLTextAreaElement | HTMLInputElement>(
    `[data-testid="${id}"]`,
  )!;
  await act(async () => {
    Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!.call(field, value);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
};
const mount = async (element: ReactElement) => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => {
    root!.render(element);
  });
};
const box = (id: string) =>
  host!.querySelector<HTMLTextAreaElement>(`[data-testid="${id}"]`)?.value;
const chat = (
  entryId: string,
  onSend: () => Promise<boolean> = async () => true,
  thread?: string,
) => (
  <ChatComposer
    entryId={entryId}
    thread={thread}
    title="Support"
    answering={false}
    sending={false}
    problem={undefined}
    onSend={onSend}
    onStop={() => undefined}
  />
);
const workspace = (entryId: string, schema: Record<string, unknown> | null) => (
  <Composer
    entryId={entryId}
    agent="Checkout"
    schema={schema}
    lastInput={undefined}
    phase={{ kind: "idle" }}
    busy={false}
    problem={undefined}
    onSend={() => undefined}
    onCancel={() => undefined}
    onContinue={() => undefined}
  />
);
const text = { type: "string" };

const ROUTER = { type: "object", properties: { question: text }, required: ["question"] };
const SEARCH = {
  type: "object",
  properties: { query: text, limit: { type: "integer" } },
  required: ["query"],
};
const fields = () =>
  [...host!.querySelectorAll<HTMLInputElement>("input, textarea")].map((field) => field.value);

describe("text typed on Home and taken along with Open", () => {
  it("is in Chat's message box, and not in another agent's", async () => {
    typedOnCard("support", "Where is order A-1042?");
    await mount(chat("other"));
    expect(box("chat-input")).toBe("");
    close();
    await mount(chat("support"));
    expect(box("chat-input")).toBe("Where is order A-1042?");
    expect(heldText(page.connection)).toEqual([]);
  });

  it("is in the workspace's message box", async () => {
    typedOnCard("router", "Is it late?", { question: "Is it late?" });
    await mount(workspace("router", ROUTER));
    expect(box("composer-message")).toBe("Is it late?");
  });

  it("is in the text field of a form", async () => {
    typedOnCard("search", "red lamps", { query: "red lamps" });
    await mount(workspace("search", SEARCH));
    expect(fields()).toContain("red lamps");
  });

  it("is in the JSON box of an agent that declares no input, as the input the card would have sent", async () => {
    typedOnCard("flow", "hello there");
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe('"hello there"');
  });
});

describe("a box that closes with text in it", () => {
  const held = () =>
    heldText(page.connection).map(({ text: words, input, thread }) => ({ words, input, thread }));

  it("hands it back for the next box, from Chat to the workspace and back, changed or not", async () => {
    typedOnCard("router", "Is it late?", { question: "Is it late?" });
    await mount(chat("router"));
    await type("chat-input", "Is it very late?");
    close();
    expect(held()).toEqual([
      { words: "Is it very late?", input: "Is it very late?", thread: undefined },
    ]);
    await mount(workspace("router", ROUTER));
    expect(box("composer-message")).toBe("Is it very late?");
    close();
    expect(held()).toEqual([
      { words: "Is it very late?", input: { question: "Is it very late?" }, thread: undefined },
    ]);
    await mount(chat("router"));
    expect(box("chat-input")).toBe("Is it very late?");
  });

  it("keeps it for the conversation it was typed in", async () => {
    await mount(chat("support", undefined, "t1"));
    await type("chat-input", "and the second parcel?");
    close();
    await mount(chat("support"));
    expect(box("chat-input")).toBe("");
    close();
    await mount(chat("support", undefined, "t1"));
    expect(box("chat-input")).toBe("and the second parcel?");
  });

  it("hands back a form as it stands, also one that is not complete, and the exact text of the JSON box", async () => {
    typedOnCard("search", "red lamps", { query: "red lamps" });
    await mount(workspace("search", SEARCH));
    close();
    expect(held()).toEqual([
      { words: "red lamps", input: { query: "red lamps" }, thread: undefined },
    ]);
    await mount(workspace("search", SEARCH));
    expect(fields()).toContain("red lamps");
    close();
    page.connection = {};
    await mount(workspace("flow", null));
    await type("run-input", '{"topic": "refu');
    close();
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe('{"topic": "refu');
  });

  it("hands back nothing that was sent, and a message that did not go after the box had closed", async () => {
    let answer: (went: boolean) => void = () => undefined;
    const send = () =>
      new Promise<boolean>((resolve) => {
        answer = resolve;
      });
    for (const went of [true, false]) {
      await mount(chat("support", send));
      await type("chat-input", "Where is it?");
      await act(async () => {
        host!.querySelector<HTMLButtonElement>('[data-testid="chat-send"]')!.click();
      });
      close();
      expect(held()).toEqual([]);
      await act(async () => {
        answer(went);
      });
      expect(held().map(({ words }) => words)).toEqual(went ? [] : ["Where is it?"]);
    }
  });

  it("holds nothing for an untouched box", async () => {
    await mount(workspace("search", SEARCH));
    close();
    await mount(workspace("flow", null));
    close();
    await mount(chat("support"));
    close();
    expect(held()).toEqual([]);
  });
});

describe("text that stands in a box when the page is loaded anew by its own Reload", () => {
  const project = (name: string, version = "1.13.2") =>
    JSON.stringify([{ name: "omega dev", version }, name, "manifest", "file", "/shop", null]);
  /** The page goes and comes back, by the same tab: nothing but its session storage is left. */
  const reload = (after = project("shop", "1.13.3"), info?: object) => {
    const gone = page.connection;
    vi.stubGlobal("location", { reload: vi.fn() });
    reloadKeepingText();
    expect(location.reload).toHaveBeenCalledTimes(1);
    vi.unstubAllGlobals();
    close();
    heldText(gone).length = 0;
    page.connection = info === undefined ? {} : { info };
    page.identity = { label: "Shop", project: after };
    restoreText();
  };
  beforeEach(() => {
    page.identity = { label: "Shop", project: project("shop") };
  });
  afterEach(() => {
    heldText(page.connection).length = 0;
    page.identity = { label: "Shop" };
    sessionStorage.clear();
  });

  it("is in the JSON box again as it was typed, also after an update, and once", async () => {
    await mount(workspace("flow", null));
    await type("run-input", '{"topic": "refunds",  "depth": 3');
    reload();
    await mount(workspace("other", null));
    expect(box("run-input")).toBe("{}");
    close();
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe('{"topic": "refunds",  "depth": 3');
    expect(sessionStorage.length).toBe(0);
    await type("run-input", "{}");
    reload();
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe("{}");
  });

  it("is in the fields of a form, and in a message box", async () => {
    await mount(workspace("search", SEARCH));
    const query = host!.querySelector<HTMLInputElement>('[data-field="/query"]')!;
    await act(async () => {
      Object.getOwnPropertyDescriptor(Object.getPrototypeOf(query), "value")!.set!.call(
        query,
        "red lamps",
      );
      query.dispatchEvent(new Event("input", { bubbles: true }));
    });
    reload();
    await mount(workspace("search", SEARCH));
    expect(fields()).toContain("red lamps");
    close();
    await mount(chat("support", undefined, "t1"));
    await type("chat-input", "And the slow lane?");
    reload();
    await mount(chat("support", undefined, "t2"));
    expect(box("chat-input")).toBe("");
    close();
    await mount(chat("support", undefined, "t1"));
    expect(box("chat-input")).toBe("And the slow lane?");
  });

  it("is still there for an agent whose page was left before the Reload", async () => {
    await mount(workspace("flow", null));
    await type("run-input", '{"topic":"refunds"}');
    close();
    reload();
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe('{"topic":"refunds"}');
  });

  const signedIn = (id: string) => ({ caller: { name: id, kind: "user", id } });
  const ANN = signedIn("ann");
  it.each([
    ["the same person", ANN, ANN, true],
    ["another person", ANN, signedIn("ben"), false],
    ["a person, where nobody was signed in", {}, ANN, false],
    ["nobody, where a person was signed in", ANN, {}, false],
  ])("is given to %s who comes back: %s", async (_who, before, after, given) => {
    page.connection = { info: before };
    await mount(workspace("flow", null));
    await type("run-input", '{"topic":"refunds"}');
    reload(undefined, after);
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe(given ? '{"topic":"refunds"}' : "{}");
  });

  it("is let go once the page asks for a key, also for the same person", async () => {
    const Gate = ({ kind }: { readonly kind: string }) => {
      useKeyAskedLetsTextGo(kind);
      return null;
    };
    for (const [gate, kept] of [
      ["checking", '{"topic":"refunds"}'],
      ["offline", '{"topic":"refunds"}'],
      ["no-token", "{}"],
      ["rejected", "{}"],
      ["forbidden", "{}"],
    ] as const) {
      page.connection = { info: ANN };
      await mount(workspace("flow", null));
      await type("run-input", '{"topic":"refunds"}');
      reload(undefined, ANN);
      await mount(<Gate kind={gate} />);
      close();
      await mount(workspace("flow", null));
      expect(box("run-input"), gate).toBe(kept);
      close();
      heldText(page.connection).length = 0;
    }
  });

  it("is not kept from an earlier connection of the same page", async () => {
    await mount(workspace("flow", null));
    await type("run-input", '{"topic":"refunds"}');
    close();
    // The page was accepted again: perhaps by somebody else.
    page.identity = { ...page.identity };
    reload();
    expect(sessionStorage.length).toBe(0);
  });

  it("goes along as far as there is room, the shortest first, and what does not fit is asked about", async () => {
    const room = 400;
    const put = Storage.prototype.setItem;
    vi.spyOn(Storage.prototype, "setItem").mockImplementation(function (this: Storage, key, text) {
      if (text.length > room) throw new DOMException("full", "QuotaExceededError");
      put.call(this, key, text);
    });
    const ask = vi.fn(() => false);
    vi.stubGlobal("confirm", ask);
    typedOnCard("long", "x".repeat(room));
    typedOnCard("short", "hello");
    vi.stubGlobal("location", { reload: vi.fn() });
    reloadKeepingText();
    expect(ask).toHaveBeenCalledWith(
      "What you typed for long is too long to be kept over the reload. Copy it first, or reload without it now?",
    );
    expect(location.reload).not.toHaveBeenCalled();
    ask.mockReturnValue(true);
    reloadKeepingText();
    expect(location.reload).toHaveBeenCalledTimes(1);
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    heldText(page.connection).length = 0;
    page.connection = {};
    restoreText();
    await mount(workspace("short", null));
    expect(box("run-input")).toBe('"hello"');
  });

  it("is not given to another project, and nothing is stored where nothing was typed", async () => {
    await mount(workspace("flow", null));
    reload();
    expect(sessionStorage.length).toBe(0);
    await mount(workspace("flow", null));
    await type("run-input", '{"topic":"refunds"}');
    reload(project("bank"));
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe("{}");
  });
});
