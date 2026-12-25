// @vitest-environment jsdom
// What a person typed on an agent's card on Home and took along with Open is in the box the agent opens with: Chat's message
// box, the workspace's message box, the text field of its form, or its JSON box; once, and only for that agent.
import { act, type ReactElement } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, describe, expect, it, vi } from "vitest";
import { Composer as ChatComposer } from "../chat/Composer.js";
import { carryText } from "./carried-text.js";
import { Composer } from "./Composer.js";

vi.mock("../connection/ConnectionProvider.js", () => ({
  useOptionalConnection: () => undefined,
  useConnection: () => undefined,
}));
(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
let host: HTMLDivElement | undefined;
let root: Root | undefined;
const close = () => {
  act(() => root?.unmount());
  host?.remove();
  root = undefined;
  host = undefined;
};
afterEach(close);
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
const chat = (entryId: string) => (
  <ChatComposer
    entryId={entryId}
    title="Support"
    answering={false}
    sending={false}
    problem={undefined}
    onSend={async () => true}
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

describe("text typed on Home and taken along with Open", () => {
  it("is in Chat's message box, once, and not in another agent's", async () => {
    carryText("support", "Where is order A-1042?");
    await mount(chat("other"));
    expect(box("chat-input")).toBe("");
    close();
    await mount(chat("support"));
    expect(box("chat-input")).toBe("Where is order A-1042?");
    close();
    await mount(chat("support"));
    expect(box("chat-input")).toBe("");
  });

  it("is in the workspace's message box", async () => {
    carryText("router", "Is it late?", { question: "Is it late?" });
    await mount(
      workspace("router", {
        type: "object",
        properties: { question: text },
        required: ["question"],
      }),
    );
    expect(box("composer-message")).toBe("Is it late?");
  });

  it("is in the text field of a form", async () => {
    carryText("search", "red lamps", { query: "red lamps" });
    await mount(
      workspace("search", {
        type: "object",
        properties: { query: text, limit: { type: "integer" } },
        required: ["query"],
      }),
    );
    expect(
      [...host!.querySelectorAll<HTMLInputElement>("input, textarea")].map((field) => field.value),
    ).toContain("red lamps");
  });

  it("is in the JSON box of an agent that declares no input, as the input the card would have sent", async () => {
    carryText("flow", "hello there");
    await mount(workspace("flow", null));
    expect(box("run-input")).toBe('"hello there"');
  });
});
