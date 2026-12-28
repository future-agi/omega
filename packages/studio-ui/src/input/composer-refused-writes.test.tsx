// @vitest-environment jsdom
// A caller whose list refuses running (a viewer) gets a read-only story composer (composer-read-only.test.tsx): nothing else may
// write into that box either. Format, a Recent input chip and ⌘↑ / ↑ recall each put text in it, so none is offered there; the
// field names both what the box says about its text (a problem, the plain-text hint) and the refusal line, the one never replacing
// the other; and Run several keeps its reason on its own line under it, the two stacked in one .refused-control column. A caller
// who may run keeps all of these. Deterministic component interactions in jsdom; not browser evidence.
import type { StudioCaller, StudioInfo } from "@omega/studio-protocol/client";
import { readFileSync } from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { forgetRefusals } from "../connection/refusals-seen.js";
import { Composer } from "./Composer.js";
import { COMPOSER_REFUSED_WORDS } from "./composer-refusal.js";
import { recallList, rememberInput } from "./recall.js";

const info = (caller: StudioCaller): StudioInfo => ({
  protocol: "studio-protocol/1.0", supported: ["1.0"], server: { name: "omega serve", version: "0.0.1" },
  project: { name: "support-desk", source: "manifest", entries: 1, loadErrors: 0 }, capabilities: ["runs", "threads"],
  store: { kind: "memory", location: null, deletesRuns: true }, tracing: { futureAgi: "off" }, docs: { openapi: null, html: null }, limits: { maxBodyBytes: 1024, outputTruncationBytes: false }, caller
});
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; forgetRefusals(); vi.restoreAllMocks(); window.localStorage.clear(); });

const viewer: StudioCaller = { name: "Vera Viewer", kind: "user", may: [] };
const ada: StudioCaller = { name: "Ada Lovelace", kind: "user", may: ["run", "threads:create", "runs:create"] };
let entry = 0;

/** The story composer of a graph that declares no input (the JSON box), with one earlier input kept for it. */
async function show(caller: StudioCaller, messageAgent = false): Promise<{ page: HTMLElement; entryId: string }> {
  const entryId = `graph-${entry += 1}`;
  rememberInput(recallList(info(caller), entryId), { topic: "refunds", depth: 2 });
  const connection = new StudioConnection("http://127.0.0.1:4190", undefined);
  vi.spyOn(connection.api, "info").mockResolvedValue(info(caller));
  await connection.probe();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  await act(async () => root!.render(<ConnectionProvider connection={connection}>
    <Composer entryId={entryId} agent="Helper" schema={null} messageAgent={messageAgent} lastInput={{ topic: "orders" }} phase={{ kind: "idle" }} onSend={vi.fn()}
      onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} onRunMany={() => undefined} />
  </ConnectionProvider>));
  return { page: host, entryId };
}
const field = (page: ParentNode, id = "run-input") => page.querySelector<HTMLTextAreaElement>(`[data-testid="${id}"]`)!;
/** What the box holds, put there as an input event would (the test's way in; a person cannot type in a read-only box). */
async function put(area: HTMLTextAreaElement, text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(area, text);
    area.dispatchEvent(new Event("input", { bubbles: true }));
  });
}
const key = async (area: HTMLElement, init: KeyboardEventInit) => {
  await act(async () => { area.dispatchEvent(new KeyboardEvent("keydown", { bubbles: true, cancelable: true, ...init })); });
};

describe("nothing writes into a composer the caller's role may not send from", () => {
  it("offers no Format and no Recent inputs in the read-only JSON box", async () => {
    const { page } = await show(viewer);
    const area = field(page);
    expect(area.readOnly).toBe(true);
    await put(area, '{"topic":"refunds"}');
    expect(page.querySelector('[data-testid="input-format"]'), "Format").toBeNull();
    expect(page.querySelector('[data-testid="recent-input"]'), "a Recent input chip").toBeNull();
  });

  it("⌘↑ and ↑ bring back no earlier input into the read-only box", async () => {
    const { page } = await show(viewer);
    const area = field(page);
    const before = area.value;
    await key(area, { key: "ArrowUp", metaKey: true });
    await key(area, { key: "ArrowUp", ctrlKey: true });
    expect(area.value).toBe(before);
    expect(page.querySelector('[data-testid="input-recall"]')).toBeNull();
    // The message box (an Agent entry's Graph): plain ↑ on its empty first line recalls there, and must not here either.
    act(() => root?.unmount()); host?.remove();
    const { page: messagePage } = await show(viewer, true);
    const box = field(messagePage, "composer-message");
    await key(box, { key: "ArrowUp" });
    await key(box, { key: "ArrowUp", metaKey: true });
    expect(box.value).toBe("");
  });

  it("names both the box's own line and the refusal: the refusal does not replace the hint or the problem", async () => {
    const { page } = await show(viewer);
    const area = field(page);
    await put(area, "Where is my order?");
    const described = (area.getAttribute("aria-describedby") ?? "").split(" ");
    expect(described).toContain("composer-refused");
    expect(document.getElementById("composer-refused")?.textContent).toBe(COMPOSER_REFUSED_WORDS);
    expect(described).toContain("composer-json-hint");
    expect(document.getElementById("composer-json-hint")).not.toBeNull();
  });

  it("a caller who may run keeps Format, Recent inputs and recall", async () => {
    const { page } = await show(ada);
    const area = field(page);
    expect(page.querySelector('[data-testid="recent-input"]')).not.toBeNull();
    await put(area, '{"topic":"refunds"}');
    expect(page.querySelector('[data-testid="input-format"]')).not.toBeNull();
    await key(area, { key: "ArrowUp", metaKey: true });
    expect(area.value).toContain("refunds");
    expect(area.getAttribute("aria-describedby") ?? "").not.toContain("composer-refused");
  });
});

describe("Run several, refused, says its reason on its own line under it", () => {
  it("stacks the button and its reason in one .refused-control column, the button marked refused", async () => {
    const { page } = await show(viewer);
    const button = page.querySelector<HTMLButtonElement>('[data-testid="run-many-open"]')!;
    expect(button.disabled).toBe(true);
    expect(button.dataset.refused).toBe("true");
    const column = button.parentElement!;
    expect(column.classList.contains("refused-control")).toBe(true);
    expect(column.parentElement!.classList.contains("composer-foot")).toBe(true);
    const note = column.querySelector('[data-testid="refused-note"]')!;
    expect(note.classList.contains("refused-line")).toBe(true);
    expect(note.textContent).toBe("Your role can't run several inputs");
  });

  it("the stylesheet makes every .refused-control one column, the control first and its reason under it", () => {
    const css = readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "../theme/studio.css"), "utf8").replace(/\/\*[\s\S]*?\*\//g, "");
    const rule = /(^|\n)\.refused-control\s*\{([^}]*)\}/.exec(css);
    expect(rule, ".refused-control rule").not.toBeNull();
    expect(rule![2]).toMatch(/display:\s*inline-flex/);
    expect(rule![2]).toMatch(/flex-direction:\s*column/);
    expect(rule![2]).toMatch(/align-items:\s*flex-start/);
  });
});
