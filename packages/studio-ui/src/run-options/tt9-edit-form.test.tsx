// @vitest-environment jsdom
// Edit state's form on phone and desktop: one line says a nested step's state is not edited here; every field is named
// by its key; Fork from here is the filled primary button beside a secondary Cancel; after a fork the confirmation comes
// into view below the sticky header; fields and toggles keep the sticky bar's height clear below them; and JSON that does
// not read is said in plain words as it is typed, not only on Fork.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint, StudioEntryStateChannel } from "@omega/studio-protocol/client";
import { StateValues } from "./EditStateDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn(), send: vi.fn(), scrolled: [] as { element: Element; options: unknown }[] }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { call: (work: (api: unknown) => unknown) => work({ send: h.send }) }, epoch: 1, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const checkpoint: StudioCheckpoint = {
  id: "cp-1", superstep: 1, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["research"],
  scheduledNodeIds: ["final"], nextNodeIds: ["final"], matchedEdgeIds: [],
  state: { nodes: { research: { name: "echo_env", ok: true, count: 2, content: { name: "STUDIO_FIXTURE_VAR" } } }, state: { notes: [] } }
};
const channels: StudioEntryStateChannel[] = [{ name: "notes", reducer: "append" } as StudioEntryStateChannel];
const answer = {
  run: { id: "run-forked", threadId: "thread-one" },
  state: { values: { nodes: { research: { name: "edited" } } } }
};

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  h.send.mockReset(); h.scrolled.length = 0;
  h.send.mockResolvedValue(answer);
  Element.prototype.scrollIntoView = function (this: Element, options?: unknown) { h.scrolled.push({ element: this, options }); };
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<StateValues checkpoint={checkpoint} nodeId="research" choices={["research"]} choose={() => undefined} channels={channels}
    threadId="thread-one" close={h.close} drawerMounted={{ current: true }} />));
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

const q = <T extends HTMLElement = HTMLElement>(id: string) => container!.querySelector<T>(`[data-testid="${id}"]`)!;
function type(field: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  act(() => { setter.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
const css = readFileSync(join(dirname(fileURLToPath(import.meta.url)), "../fork/fork.css"), "utf8");
const rulesFor = (selector: string) => [...css.matchAll(/([^{}]+)\{([^}]*)\}/g)]
  .filter(([, selectors]) => selectors!.includes(selector)).map(([, , body]) => body).join(";");
/** The text an element's accessible name is made of (aria-labelledby, aria-label, then its labels). */
const nameOf = (element: HTMLElement) => {
  const by = element.getAttribute("aria-labelledby");
  if (by !== null) return by.split(/\s+/).map((id) => document.getElementById(id)?.textContent ?? "").join(" ");
  return element.getAttribute("aria-label") ?? "";
};

describe("Edit state's form, phone and desktop", () => {
  it("says in one line that a nested step's state is not edited here", () => {
    expect(q("edit-state-nested-note").textContent).toMatch(/nested step/i);
    expect(q("edit-state-nested-note").textContent).toMatch(/top-level/);
  });

  it("names every field by its key", () => {
    for (const key of ["name", "ok", "count", "content"]) expect(nameOf(q(`state-field-${key}`)), key).toMatch(new RegExp(`^${key}\\b`));
    expect(nameOf(q("edit-state-channel-add-notes"))).toMatch(/^notes\b/);
  });

  it("makes Fork from here the filled primary button and keeps Cancel secondary", () => {
    expect(q("edit-state-save").getAttribute("data-variant")).toBe("primary");
    const cancel = [...q("edit-state-actions").querySelectorAll("button")].find((found) => found.textContent === "Cancel")!;
    expect(cancel.getAttribute("data-variant")).toBe("secondary");
  });

  it("brings Forked from here into view below the sticky header after a fork", async () => {
    await act(async () => { q("edit-state-save").click(); await Promise.resolve(); await Promise.resolve(); });
    const line = q("edit-state-forked");
    expect(line.textContent).toContain("Forked from here");
    const last = h.scrolled.at(-1);
    expect(last?.element).toBe(line);
    expect(last?.options).toMatchObject({ block: "start" });
    expect(rulesFor(".edit-state-forked")).toMatch(/scroll-margin-top:\s*var\(--edit-head-height\)/);
    expect(css).toMatch(/--edit-head-height:\s*\d+px/);
  });

  it("keeps the sticky bar's height clear below the fields, the tree and Edit as JSON in every host", () => {
    const rule = /([^{}]*)\{[^}]*scroll-margin-bottom:\s*calc\(var\(--fork-bar-height\)[^}]*\}/g;
    const selectors = [...css.matchAll(rule)].map((found) => found[1]!).join(",");
    expect(selectors).toMatch(/\.fork-stage\b/);
    for (const part of [".text-button", "summary", "details"]) expect(selectors, part).toContain(part);
  });

  it("says JSON that does not read in plain words as it is typed", () => {
    act(() => q("edit-state-as-json").click());
    type(q<HTMLTextAreaElement>("state-json"), "{ \"name\": ");
    const said = container!.querySelector('[role="alert"]');
    expect(said?.textContent).toMatch(/isn't valid JSON/);
    expect(said?.textContent).not.toMatch(/Unexpected|position|token/);
    expect(q<HTMLButtonElement>("edit-state-save").disabled).toBe(true);
    type(q<HTMLTextAreaElement>("edit-state-channel-add-notes"), "[1,");
    expect(container!.textContent).toMatch(/notes isn't valid JSON/);
    expect(container!.textContent).not.toMatch(/Unexpected/);
  });
});
