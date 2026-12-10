// @vitest-environment jsdom
// A value the server hid ("[redacted]", whole or as a part such as content.value) is a locked row in Edit state: it reads
// "kept as is (hidden)", has no box to type in and raises no alert, and a fork that leaves it alone sends nothing for it,
// so the server keeps the real value. Once a change would write its key whole, the row offers Replace hidden value, which
// turns it into a box; Fork from here is off with a reason that points at that button.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { StateValues } from "./EditStateDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn(), send: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => ({
  useConnection: () => ({ connection: { call: (work: (api: unknown) => unknown) => work({ send: h.send }) }, epoch: 1, gate: { kind: "ready" } }), useLive: () => true
}));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const checkpoint: StudioCheckpoint = {
  id: "cp-1", superstep: 1, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["research"],
  scheduledNodeIds: ["final"], nextNodeIds: ["final"], matchedEdgeIds: [],
  state: { nodes: { research: { name: "echo_env", token: "[redacted]", content: { name: "STUDIO_FIXTURE_VAR", value: "[redacted]" } } } }
};

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  h.send.mockReset();
  h.send.mockImplementation(() => new Promise(() => undefined));
  Element.prototype.scrollIntoView = () => undefined;
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<StateValues checkpoint={checkpoint} nodeId="research" choices={["research"]} choose={() => undefined}
    threadId="thread-one" close={h.close} drawerMounted={{ current: true }} />));
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

const q = <T extends HTMLElement = HTMLElement>(id: string) => container!.querySelector<T>(`[data-testid="${id}"]`)!;
const row = (path: string) => container!.querySelector<HTMLElement>(`[data-testid="edit-state-hidden-value"][data-path="${path}"]`)!;
function type(field: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  act(() => { setter.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
const sent = () => (h.send.mock.calls.at(-1)?.[2] ?? {}) as { readonly values?: Record<string, unknown>; readonly asNode?: string };
const button = (scope: HTMLElement, words: string) => [...scope.querySelectorAll("button")].find((found) => found.textContent === words);
const fork = () => act(async () => { q("edit-state-save").click(); await Promise.resolve(); });

describe("Edit state with values the server hid", () => {
  it("shows each hidden value as a locked row with no box and no alert, and forks without touching it", async () => {
    for (const path of ["token", "content.value"]) {
      expect(row(path), path).not.toBeNull();
      expect(row(path).textContent, path).toContain("kept as is (hidden)");
      expect(row(path).querySelector("input, textarea, select"), `${path} has no box to type in`).toBeNull();
    }
    expect(container!.textContent).not.toContain("[redacted]");
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(q<HTMLButtonElement>("edit-state-save").disabled).toBe(false);
    await fork();
    expect(container!.querySelector('[role="alert"]'), "no alert after Fork").toBeNull();
    expect(h.send).toHaveBeenCalledTimes(1);
    const values = sent().values ?? {};
    expect(JSON.stringify(sent())).not.toContain("[redacted]");
    expect(Object.hasOwn(values, "token"), "the hidden token is left out, so the server keeps it").toBe(false);
    expect(Object.hasOwn(values, "content"), "content holds a hidden part and is as it was: left out").toBe(false);
  });

  it("sends only the step when nothing but hidden values would be sent", async () => {
    act(() => root!.render(<StateValues key="only-hidden" checkpoint={{ ...checkpoint, state: { nodes: { research: { token: "[redacted]" } } } }} nodeId="research"
      choices={["research"]} choose={() => undefined} threadId="thread-one" close={h.close} drawerMounted={{ current: true }} />));
    expect(q<HTMLButtonElement>("edit-state-save").disabled).toBe(false);
    await fork();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(sent().asNode).toBe("research");
    expect(Object.hasOwn(sent(), "values"), "the server writes the step's own output back").toBe(false);
  });

  it("offers Replace hidden value once a change would write the hidden part's key whole, and sends what is typed there", async () => {
    type(q<HTMLTextAreaElement>("state-field-content"), JSON.stringify({ name: "sample-edited-name" }));
    const save = q<HTMLButtonElement>("edit-state-save");
    expect(save.disabled, "Fork from here waits for a value for content.value").toBe(true);
    const reason = q("edit-state-hidden-problem");
    expect(reason.textContent).toContain("Replace hidden value");
    expect(save.getAttribute("aria-describedby")).toContain(reason.id);
    expect(container!.textContent).not.toMatch(/type a value for value too/);
    const replace = button(row("content.value"), "Replace hidden value");
    expect(replace, "the locked row offers the way out").toBeDefined();
    act(() => replace!.click());
    const box = row("content.value").querySelector<HTMLInputElement>("input")!;
    expect(box, "the row is a box to type in").not.toBeNull();
    expect(box.labels?.[0]?.textContent).toContain("content.value");
    type(box, "sample-value-2");
    expect(save.disabled).toBe(false);
    await fork();
    expect(sent().values?.content).toEqual({ name: "sample-edited-name", value: "sample-value-2" });
    expect(Object.hasOwn(sent().values ?? {}, "token")).toBe(false);
  });

  it("replaces a whole hidden value on request, refuses [redacted] typed back, and goes back to keeping it", async () => {
    act(() => button(row("token"), "Replace hidden value")!.click());
    const box = row("token").querySelector<HTMLInputElement>("input")!;
    type(box, "[redacted]");
    expect(q<HTMLButtonElement>("edit-state-save").disabled).toBe(true);
    type(box, "new-token");
    expect(q<HTMLButtonElement>("edit-state-save").disabled).toBe(false);
    await fork();
    expect(sent().values?.token).toBe("new-token");
    expect(Object.hasOwn(sent().values ?? {}, "content")).toBe(false);
  });

  it("can go back to keeping a hidden value", () => {
    act(() => button(row("token"), "Replace hidden value")!.click());
    act(() => button(row("token"), "Keep hidden value")!.click());
    expect(row("token").querySelector("input")).toBeNull();
    expect(row("token").textContent).toContain("kept as is (hidden)");
  });

  it("keeps hidden values out of Edit as JSON and leaves them out of the fork", async () => {
    act(() => q("edit-state-as-json").click());
    expect(q<HTMLTextAreaElement>("state-json").value).not.toContain("[redacted]");
    expect(row("content.value").textContent).toContain("kept as is (hidden)");
    await fork();
    expect(container!.querySelector('[role="alert"]')).toBeNull();
    expect(JSON.stringify(sent())).not.toContain("[redacted]");
    expect(Object.hasOwn(sent().values ?? {}, "content")).toBe(false);
  });
});
