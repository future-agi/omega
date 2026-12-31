// @vitest-environment jsdom
// A person goes on typing while the run's questions are answered elsewhere: whatever card comes, and in whatever order the
// page learns of it, no letter approves. The real card on the real rule; the server is a list of what was sent.
import type { StudioInterrupt } from "@omega/studio-protocol/client";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { forgetCards } from "./card-focus.js";
import { DecisionCard } from "./DecisionCard.js";
import { clearAllDrafts, followQuestions } from "./kept-drafts.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({
  sent: [] as string[],
  pending: [] as unknown[],
}));
vi.mock("../connection/ConnectionProvider.js", async (original) => ({
  ...(await original<typeof import("../connection/ConnectionProvider.js")>()),
  useConnection: () => ({
    connection: {
      info: {},
      call: async (work: (api: unknown) => unknown) =>
        work({
          send: async (_method: string, path: string) => {
            h.sent.push(decodeURIComponent(path.split("/").at(-2)!));
            return new Promise(() => undefined);
          },
        }),
    },
  }),
}));
vi.mock("../changes/ProjectProvider.js", () => ({
  useWaiting: () => ({
    pending: h.pending,
    known: {},
    decisions: h.pending,
    record: () => undefined,
  }),
  useProject: () => ({ project: { threads: {} } }),
}));

const at = "2026-12-26T10:00:00.000Z";
const ask = (step: string, turn: number): StudioInterrupt => ({
  id: `${step}#${turn}`,
  runId: "run-a",
  threadId: "t",
  entryId: "payout",
  workflowId: "payout",
  kind: "approval",
  nodeId: step,
  label: step,
  key: step,
  checkpointId: `cp-${turn}`,
  reason: `Pays ${step}.`,
  input: null,
  answerSchema: null,
  breakpoint: null,
  tool: null,
  decisions: ["approve", "reject"],
  status: "pending",
  createdAt: at,
  updatedAt: at,
  expiresAt: null,
  resolution: null,
});

let root: Root;
let host: HTMLDivElement;
let now = 1_000_000;
/** The card of `item`, or none; `list` is what the page's list holds by then: it can be late. */
const show = async (
  item: StudioInterrupt | undefined,
  list: readonly StudioInterrupt[] = item === undefined ? [] : [item],
) => {
  h.pending = [...list];
  followQuestions(list);
  await act(async () =>
    root.render(
      item === undefined ? null : (
        <DecisionCard
          key={item.id}
          interrupt={item}
          asker={item.nodeId}
          view={undefined}
          title={(id) => id}
          onDecided={() => undefined}
          onSelectNode={() => undefined}
          canOpenRecord={false}
        />
      ),
    ),
  );
};
const field = (id: string) => host.querySelector<HTMLTextAreaElement>(`[data-testid="${id}"]`);
const press = (target: Element) =>
  act(async () => {
    target.dispatchEvent(new MouseEvent("pointerdown", { bubbles: true, cancelable: true }));
    (target as HTMLElement).focus?.();
    target.dispatchEvent(new MouseEvent("click", { bubbles: true, cancelable: true }));
  });
const key = (name: string) =>
  act(async () => {
    const target = document.activeElement ?? document.body;
    const free = target.dispatchEvent(
      new KeyboardEvent("keydown", { key: name, bubbles: true, cancelable: true }),
    );
    if (!free || name.length !== 1 || !(target instanceof HTMLTextAreaElement)) return;
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(
      target,
      `${target.value}${name}`,
    );
    target.setSelectionRange(target.value.length, target.value.length);
    target.dispatchEvent(new Event("input", { bubbles: true }));
  });
const type = async (words: string) => {
  for (const letter of words) {
    now += 80;
    await key(letter);
  }
};
const held = () => host.querySelector('[data-testid="decision-keys-held"]') !== null;

beforeEach(() => {
  h.sent.length = 0;
  now += 60_000;
  vi.spyOn(Date, "now").mockImplementation(() => now);
  vi.spyOn(HTMLElement.prototype, "getClientRects").mockImplementation(function (
    this: HTMLElement,
  ) {
    return { length: this.isConnected ? 1 : 0 } as DOMRectList;
  });
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});
afterEach(async () => {
  await act(async () => root.unmount());
  host.remove();
  clearAllDrafts();
  forgetCards();
  vi.restoreAllMocks();
});

describe("a card that comes while a person types", () => {
  const writes = async () => {
    await show(ask("refund", 1), [ask("refund", 1), ask("discount", 1)]);
    await press(field("decision-reason")!);
    await type("a man ");
  };

  it("gives the field back with the text when the same is asked again", async () => {
    await writes();
    await show(ask("refund", 2));
    await type("called again");
    expect([field("decision-reason")!.value, h.sent]).toEqual(["a man called again", []]);
    // Esc leaves the field for the card: the key is meant for it then.
    await key("Escape");
    await key("a");
    expect(h.sent).toEqual(["refund#2"]);
  });

  it("does so after another card stood there for a moment, and after none did", async () => {
    await writes();
    await show(ask("discount", 1), [ask("refund", 1), ask("discount", 1)]);
    await type("a");
    await show(undefined, []);
    await type("a");
    await show(ask("refund", 2));
    await type("called");
    expect([field("decision-reason")!.value, h.sent]).toEqual(["a man called", []]);
  });

  it.each([
    ["the page's list knows that the open one went", [ask("discount", 1)]],
    ["the list does not know it yet", [ask("refund", 1), ask("discount", 1)]],
  ])("holds the keys of every next one: %s", async (_, list) => {
    await writes();
    for (const next of [
      ask("discount", 1),
      ask("discount", 2),
      ask("shipping", 2),
      ask("shipping", 3),
    ]) {
      await show(next, next.id === "discount#1" ? list : [next]);
      expect([next.id, held(), document.activeElement === document.body]).toEqual([
        next.id,
        true,
        true,
      ]);
      await type("called and asked ra");
      expect(field("decision-reason")!.value).toBe("");
    }
    expect(h.sent).toEqual([]);
    // A person who stopped long ago still has to go to the card first.
    now += 60_000;
    field("decision-reason")!.closest<HTMLElement>('[data-testid="decision"]')!.focus();
    await key("a");
    expect(h.sent).toEqual([]);
    await press(host.querySelector(".decision-head")!);
    host.querySelector<HTMLElement>('[data-testid="decision"]')!.focus();
    expect(held()).toBe(false);
    await key("a");
    expect(h.sent).toEqual(["shipping#3"]);
  });

  it("lets the rest of a sentence be no key of the page, until the person stops or clicks", async () => {
    const page = vi.fn();
    const listen = (event: KeyboardEvent) => page(event.key);
    window.addEventListener("keydown", listen);
    await writes();
    page.mockClear();
    await show(ask("discount", 1));
    await type("d k b");
    await show(undefined, []);
    await type("d");
    expect(page).not.toHaveBeenCalled();
    now += 5_000;
    await key("k");
    expect(page.mock.calls).toEqual([["k"]]);
    // A field of its own gets its letters, and so does the page once the person clicked anywhere.
    await writes();
    page.mockClear();
    await show(ask("shipping", 1));
    await press(document.body);
    await key("d");
    expect(page.mock.calls).toEqual([["d"]]);
    window.removeEventListener("keydown", listen);
  });

  it("holds them also when the letters went to no field", async () => {
    await show(ask("refund", 1));
    await key("x");
    await show(ask("discount", 1));
    await key("a");
    expect([held(), h.sent]).toEqual([true, []]);
  });
});

describe("a card the person brought", () => {
  it("works at once: the first one, the next after an own answer, also when that is asked anew", async () => {
    await show(ask("refund", 1), [ask("refund", 1), ask("discount", 1)]);
    await key("a");
    await show(ask("discount", 1), [ask("discount", 1)]);
    now += 300;
    await show(ask("discount", 2));
    expect(held()).toBe(false);
    await key("a");
    expect(h.sent).toEqual(["refund#1", "discount#2"]);
  });

  it("works at once when its row was pressed, and after the person went to another page", async () => {
    await show(ask("refund", 1), [ask("refund", 1), ask("discount", 1)]);
    const row = document.createElement("a");
    row.href = "#";
    row.dataset.interruptId = "discount#1";
    document.body.append(row);
    await press(row);
    await show(ask("discount", 1), [ask("refund", 1), ask("discount", 1)]);
    await key("a");
    expect(h.sent).toEqual(["discount#1"]);
    delete row.dataset.interruptId;
    await show(undefined, [ask("shipping", 1)]);
    now += 30_000;
    await press(row);
    await show(ask("shipping", 1));
    await key("a");
    expect(h.sent).toEqual(["discount#1", "shipping#1"]);
    row.remove();
  });

  it("does not work when it came by itself to somebody who only looks", async () => {
    await show(ask("refund", 7));
    now += 30_000;
    await show(ask("discount", 7));
    expect(held()).toBe(true);
    await key("a");
    expect(h.sent).toEqual([]);
    await key("Tab");
    await key("a");
    expect(h.sent).toEqual(["discount#7"]);
  });
});

it("leaves the keyboard on the branches' switcher, where the next key goes on to another branch", async () => {
  const beside = document.body.appendChild(document.createElement("div"));
  beside.innerHTML =
    '<span class="version-switch"><button type="button">Next branch</button></span><button type="button" id="other">Other</button>';
  try {
    const next = beside.querySelector("button")!;
    next.focus();
    await show(ask("Refund", 1));
    expect(host.querySelector('[data-testid="decision"]')).not.toBeNull();
    expect(document.activeElement).toBe(next);
    await show(undefined);
    beside.querySelector<HTMLButtonElement>("#other")!.focus();
    await show(ask("Refund", 2));
    expect(document.activeElement).not.toBe(beside.querySelector("#other"));
  } finally {
    beside.remove();
  }
});
