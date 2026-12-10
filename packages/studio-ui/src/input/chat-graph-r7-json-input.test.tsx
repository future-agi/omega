// An input of several fields, run as JSON to an agent that takes a message: the Graph's Input node shows every field
// (as Chat does), and the composer says it stayed in JSON and offers one click back to a plain message instead of a red
// error. Node hook/event tests with the package's ActionHost, as ux-json-input.test.tsx.
import { Children, isValidElement, type ReactElement, type ReactNode } from "react";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { gedge, gnode, graphDoc } from "../graph/map-test-runs.js";
import { previewLine, type StepRecord } from "../graph/node-preview.js";
import { ActionHost, change, click, controls } from "../presets/actions.test-helpers.js";
import { Composer } from "./Composer.js";
import type { InputSchema } from "./composer-shape.js";

vi.mock("react", async (original) => (await import("../presets/actions.test-helpers.js")).hookReact(await original<typeof import("react")>()));

const messageSchema: InputSchema = { type: "object", required: ["question"], properties: { question: { type: "string" } } };
const asked = { question: "slow please", priority: "high" };
let host: ActionHost | undefined;

type NodeProps = { children?: ReactNode; "data-mode"?: string; onSubmit?: (event: { preventDefault: () => void }) => void };
const one = (id: string) => controls(host!.tree, id)[0] as ReactElement<NodeProps> | undefined;
const mode = () => one("input-editor")!.props["data-mode"];
function text(node: ReactNode): string {
  return Children.toArray(node).map((child) => typeof child === "string" || typeof child === "number" ? String(child)
    : isValidElement<NodeProps>(child) ? text(child.props.children) : "").join("");
}
function messageBox(): { value: string } {
  const textarea = one("composer-message") as unknown as { ref: (element: { value: string } | null) => void };
  const element = { value: "" };
  textarea.ref(element);
  return element;
}
function composer(entryId: string, onSend = vi.fn()) {
  host = new ActionHost(() => <Composer entryId={entryId} agent="Support" schema={messageSchema} lastInput={undefined} phase={{ kind: "idle" }}
    onSend={onSend} onCancel={() => undefined} onContinue={() => undefined} busy={false} problem={undefined} />);
  return onSend;
}

beforeEach(() => { vi.stubGlobal("document", { activeElement: null, getElementById: () => null }); });
afterEach(() => { host?.unmount(); host = undefined; vi.unstubAllGlobals(); });

describe("an input of several fields", () => {
  it("the Graph's Input node shows every field, as Chat does", () => {
    const graph = graphDoc([gnode("input", "input"), gnode("final", "output")], [gedge("input", "final")]);
    const record = { nodeId: "input", kind: "input", status: "completed", input: asked, output: asked } as unknown as StepRecord;
    const shown = previewLine(record, graph, new Set())?.full ?? "";
    expect(shown === "question slow please · priority high", "the Input node names both fields as key value pairs").toBe(true);
    // A JSON text of the same input reads the same; a one-message input stays its words.
    const fromText = previewLine({ ...record, output: JSON.stringify(asked) } as StepRecord, graph, new Set())?.full ?? "";
    expect(fromText === "question slow please · priority high", "a JSON text input names both fields").toBe(true);
    const single = previewLine({ ...record, output: { question: "slow please" } } as StepRecord, graph, new Set())?.full ?? "";
    expect(single === "slow please", "a one-message input shows its words").toBe(true);
  });

  it("after a JSON run, the composer says it is in JSON and goes back to a message in one click", () => {
    const onSend = composer("r7-json-back");
    click(host!, "input-mode");
    expect(mode()).toBe("raw");
    change(host!, "run-input", JSON.stringify(asked));
    one("input-editor")!.props.onSubmit!({ preventDefault: vi.fn() }); host!.render();
    expect(onSend).toHaveBeenCalledTimes(1);
    expect(mode()).toBe("raw");
    expect(text(one("input-json-mode")?.props.children).includes("JSON input"), "the composer says it stayed in JSON").toBe(true);
    // Message no longer answers with a red error: the way back is offered where it was.
    click(host!, "input-mode");
    expect(one("input-problem"), "no red error for an input of several fields").toBeUndefined();
    expect(mode()).toBe("raw");
    click(host!, "input-back-message");
    expect(mode()).toBe("message");
    expect(messageBox().value === "slow please", "only the message field's words are kept").toBe(true);
    expect(one("input-problem")).toBeUndefined();
    expect(one("input-json-mode")).toBeUndefined();
  });

  it("invalid JSON keeps its error and offers no way back", () => {
    composer("r7-json-bad");
    click(host!, "input-mode");
    change(host!, "run-input", '{"question": ');
    click(host!, "input-mode");
    expect(one("input-problem")).toBeDefined();
    expect(one("input-back-message")).toBeUndefined();
  });
});
