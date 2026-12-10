// @vitest-environment jsdom
// Edit state's form reads as one set of fields: the typed text field has the same padding, border, corners and
// background as the others, with no spellcheck; "Step to edit" keeps a gap before its select; Edit as JSON sits above
// the fields, where the sticky Fork from here bar cannot cover it, and the bar sits flush with the bottom of the panel
// it scrolls in (nothing shows under it); and Fork from here is off while a field's JSON is not valid, on every screen.
import { readFileSync } from "node:fs";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { StudioCheckpoint } from "@omega/studio-protocol/client";
import { StateValues } from "./EditStateDrawer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

const h = vi.hoisted(() => ({ navigate: vi.fn(), close: vi.fn() }));
vi.mock("../connection/ConnectionProvider.js", () => ({ useConnection: () => ({ connection: { call: vi.fn() }, epoch: 1, gate: { kind: "ready" } }), useLive: () => true }));
vi.mock("../router/useRoute.js", () => ({ useRoute: () => [{ kind: "home" }, h.navigate] }));
vi.mock("../fork/JsonEditor.js", () => ({ JsonEditor: ({ initial, label, onChange }: import("../fork/JsonEditor.js").JsonEditorProps) =>
  <textarea data-testid="state-json" aria-label={label} defaultValue={initial} onChange={(event) => onChange(event.target.value)} /> }));

const checkpoint: StudioCheckpoint = {
  id: "cp-1", superstep: 1, phase: "after_superstep", createdAt: "2026-11-16T00:00:00Z", completedNodeIds: ["research"],
  scheduledNodeIds: ["final"], nextNodeIds: ["final"], matchedEdgeIds: [],
  state: { nodes: { research: { name: "echo_env", ok: true, count: 2, content: { name: "STUDIO_FIXTURE_VAR" } } } }
};

let root: Root | undefined, container: HTMLElement | undefined;
beforeEach(() => {
  Element.prototype.scrollIntoView = () => undefined;
  container = document.createElement("div"); document.body.append(container);
  root = createRoot(container);
  act(() => root!.render(<StateValues checkpoint={checkpoint} nodeId="research" choices={["research"]} choose={() => undefined}
    threadId="thread-one" close={h.close} drawerMounted={{ current: true }} />));
});
afterEach(() => { act(() => root?.unmount()); root = undefined; container?.remove(); });

const q = <T extends HTMLElement = HTMLElement>(id: string) => container!.querySelector<T>(`[data-testid="${id}"]`)!;
function type(field: HTMLTextAreaElement | HTMLInputElement, text: string) {
  const setter = Object.getOwnPropertyDescriptor(Object.getPrototypeOf(field), "value")!.set!;
  act(() => { setter.call(field, text); field.dispatchEvent(new Event("input", { bubbles: true })); });
}
const read = (path: string) => readFileSync(join(dirname(fileURLToPath(import.meta.url)), path), "utf8");
const css = read("../fork/fork.css"), inputCss = read("../input/input.css");
/** The declarations of every rule (in `sheet`, else fork.css) whose selector names `selector`, joined. */
const rulesFor = (selector: string, sheet = css) => [...sheet.matchAll(/([^{}]+)\{([^}]*)\}/g)]
  .filter(([, selectors]) => selectors!.includes(selector)).map(([, , body]) => body).join(";");

describe("Edit state's form", () => {
  it("styles the typed text field as the other fields, with spellcheck off on every state field", () => {
    for (const key of ["name", "count"]) expect(q(`state-field-${key}`).className, `${key} is a text field, as Studio's others`).toContain("text-field");
    const field = rulesFor(".text-field", inputCss);
    expect(field, "the fields' border").toMatch(/border:\s*1px solid var\(--border-strong\)/);
    expect(field, "the fields' rounded corners").toMatch(/border-radius:\s*var\(--radius\)/);
    expect(field, "the surface background, light and dark").toMatch(/background:\s*var\(--surface\)/);
    const box = rulesFor(".fork-stage textarea");
    expect(box, "inner padding").toMatch(/padding:\s*10px/);
    expect(box, "a text box grows with its value, not the one-line field's height").toMatch(/height:\s*auto/);
    for (const key of ["name", "count", "content"]) expect(q(`state-field-${key}`).getAttribute("spellcheck"), key).toBe("false");
  });

  it("keeps a gap between Step to edit and its select", () => {
    const select = q("edit-state-node");
    const label = select.closest("label")!;
    expect(label.className).toContain("state-form-step");
    expect(rulesFor(".state-form-step")).toMatch(/gap:\s*10px/);
  });

  it("puts Edit as JSON above the fields, where the sticky bar cannot cover it, and pins the bar flush to the panel's foot", () => {
    const toggle = q("edit-state-as-json"), form = q("state-form");
    expect(toggle.compareDocumentPosition(form) & Node.DOCUMENT_POSITION_FOLLOWING, "Edit as JSON comes before the fields").toBeTruthy();
    expect(rulesFor(".fork-actions-bar"), "the bar reaches the foot of its drawer or sheet, nested in a list or not").toMatch(/bottom:\s*-16px/);
  });

  it("turns Fork from here off while a field's JSON is not valid, and on again once it is", () => {
    const fork = q<HTMLButtonElement>("edit-state-save");
    expect(fork.disabled).toBe(false);
    type(q<HTMLTextAreaElement>("state-field-content"), "{ \"name\": \"oops\",");
    expect(container!.textContent).toContain("content isn't valid JSON yet.");
    expect(fork.disabled, "Fork from here is off while content is not JSON").toBe(true);
    type(q<HTMLTextAreaElement>("state-field-content"), "{ \"name\": \"fixed\" }");
    expect(fork.disabled).toBe(false);
  });

  it("turns Fork from here off as JSON while a value has the wrong type", () => {
    act(() => q("edit-state-as-json").click());
    type(q<HTMLTextAreaElement>("state-json"), JSON.stringify({ name: 3, ok: true, count: 2, content: {} }));
    expect(container!.textContent).toContain("name needs text");
    expect(q<HTMLButtonElement>("edit-state-save").disabled).toBe(true);
  });
});
