// @vitest-environment jsdom
// An Agent entry's Graph composer is a message box, as Chat's is: plain words, Enter sends, and what is sent is the same
// message Chat sends (the text itself, which goes as the conversation's next chat message). Raw JSON is behind
// "Advanced input", and its example is the agent's real input (a quoted message), never made-up fields.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
afterEach(() => { act(() => root?.unmount()); host?.remove(); root = undefined; host = undefined; });

function show(lastInput?: unknown) {
  const onSend = vi.fn();
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
  act(() => root!.render(<Composer entryId="support-graph" agent="Support" schema={null} lastInput={lastInput} phase={{ kind: "idle" }} busy={false}
    problem={undefined} onSend={onSend} onCancel={() => undefined} onContinue={() => undefined} messageAgent />));
  return onSend;
}
const q = (id: string) => host!.querySelector<HTMLElement>(`[data-testid="${id}"]`);

describe("an Agent entry's Graph composer", () => {
  it("is a plain message box where Enter sends the message as Chat sends it", () => {
    const onSend = show();
    expect(host!.textContent).not.toContain("Input (JSON)");
    const box = q("composer-message") as HTMLTextAreaElement | null;
    expect(box).not.toBeNull();
    box!.value = "Where is my order?";
    act(() => { box!.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true })); });
    expect(onSend).toHaveBeenCalledWith("Where is my order?");
  });
  it("keeps raw JSON behind Advanced input, with an example of the agent's real input", () => {
    show();
    const toggle = q("input-mode");
    expect(toggle?.textContent).toBe("Advanced input");
    act(() => toggle!.click());
    expect(host!.textContent).toContain("Input (JSON)");
    expect(host!.textContent).not.toMatch(/topic|depth/);
    expect(q("input-note")?.textContent).toContain("\"Where is my order?\"");
    expect(q("input-mode")?.textContent).toBe("Message");
  });
  it("opens Advanced input on the conversation's last message when the box is empty", () => {
    show("Thanks for all of that help");
    act(() => q("input-mode")!.click());
    expect((q("run-input") as HTMLTextAreaElement).value).toBe(JSON.stringify("Thanks for all of that help", null, 2));
  });
});
