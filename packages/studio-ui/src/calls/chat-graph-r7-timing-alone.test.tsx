// Three small things beside the map: a one-field input on the Graph's Input node reads as Chat says it (its words,
// not `question: "…"`); the composer's JSON note is a live status, so Message's answer is heard; and Timing alone in
// the map head is a pressed/unpressed button, never a lone radio that unchecks itself. Node hook/event tests with the
// package's ActionHost, as input/chat-graph-r7-json-input.test.tsx.
import { type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import { previewLine, type StepRecord } from "../graph/node-preview.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { Composer } from "../input/Composer.js";
import type { InputSchema } from "../input/composer-shape.js";
import { MapTimingToggle } from "./MapTimingToggle.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

type Props = Record<string, unknown> & { children?: ReactNode };
let host: ActionHost | undefined;
const one = (id: string) => (host === undefined ? undefined : controls(host.tree, id)[0]) as ReactElement<Props> | undefined;
function roles(node: ReactNode, found: string[] = []): string[] {
  if (Array.isArray(node)) { for (const child of node) roles(child, found); return found; }
  if (node === null || typeof node !== "object" || !("props" in node)) return found;
  const props = (node as ReactElement<Props>).props;
  if (typeof props.role === "string") found.push(props.role);
  roles(props.children, found);
  return found;
}

beforeEach(() => {
  vi.stubGlobal("document", { activeElement: null, getElementById: () => null, addEventListener: () => undefined, removeEventListener: () => undefined });
});
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("a one-field input on the Graph's Input node", () => {
  it("reads as its words, as Chat's turn shows it", () => {
    const graph = graphDoc([gnode("input", "input"), gnode("final", "output")], [gedge("input", "final")]);
    const record = { nodeId: "input", kind: "input", status: "completed", input: { question: "Which lane?" }, output: { question: "Which lane?" } } as unknown as StepRecord;
    const shown = previewLine(record, graph, new Set())?.full;
    expect(shown === "Which lane?", "the Input node shows the question's words").toBe(true);
  });
});

describe("the composer's JSON note", () => {
  it("is a live status, and its Back to message still goes back", () => {
    const schema: InputSchema = { type: "object", required: ["question"], properties: { question: { type: "string" } } };
    host = new ActionHost(() => <Composer entryId="r7-note-status" agent="Support" schema={schema} lastInput={undefined} phase={{ kind: "idle" }}
      onSend={vi.fn()} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
    click(host, "input-mode");
    change(host, "run-input", JSON.stringify({ question: "slow please", priority: "high" }));
    click(host, "input-mode");
    expect(one("input-json-mode")?.props.role === "status", "the note is announced (role=status)").toBe(true);
    click(host, "input-back-message");
    expect(one("input-editor")?.props["data-mode"] === "message", "Back to message goes back").toBe(true);
  });
});

describe("Timing alone in the map head", () => {
  function toggle(shown: boolean, onToggle = vi.fn()) {
    host = new ActionHost(() => <MapTimingToggle timing={{ shown, toggle: onToggle }} alone />);
    return onToggle;
  }

  it("is one pressed/unpressed button, not a lone radio", () => {
    toggle(false);
    const timing = one("map-timing-toggle");
    expect(timing?.type === "button", "Timing is a button").toBe(true);
    expect(timing?.props["aria-pressed"] === false, "not pressed while the map is shown").toBe(true);
    expect(timing?.props.title === "Timing (Shift+T)", "its title names Shift+T").toBe(true);
    expect(roles(host!.tree).some((role) => role === "radio" || role === "radiogroup"), "no radio group around one choice").toBe(false);
  });

  it("is pressed while Timing is shown, and a click toggles it", () => {
    const onToggle = toggle(true);
    expect(one("map-timing-toggle")?.props["aria-pressed"] === true, "pressed while Timing is shown").toBe(true);
    click(host!, "map-timing-toggle");
    expect(onToggle).toHaveBeenCalledTimes(1);
  });
});
