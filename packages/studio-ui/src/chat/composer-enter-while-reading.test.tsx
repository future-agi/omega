// @vitest-environment jsdom
// Pressing Enter in the chat box while the chat loads queues the message and sends it once reading ends,
// showing a quiet note in the meantime. Blank input does nothing, and clearing the box drops the queued send.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { Composer, type ComposerProps } from "./Composer.js";

(globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;

vi.mock("../connection/ConnectionProvider.js", () => ({ useOptionalConnection: () => undefined, useConnection: () => undefined }));

let root: Root;
let host: HTMLDivElement;

beforeEach(() => {
  host = document.createElement("div");
  document.body.append(host);
  root = createRoot(host);
});

afterEach(async () => {
  await act(async () => { root.unmount(); });
  host.remove();
});

async function render(reading: boolean, onSend: ComposerProps["onSend"], thread: string | null = "thread_a"): Promise<void> {
  await act(async () => {
    root.render(<Composer title="Support" answering={false} sending={false} problem={undefined} onSend={onSend} onStop={() => undefined} reading={reading} thread={thread ?? undefined} />);
  });
}

const input = () => host.querySelector<HTMLTextAreaElement>('[data-testid="chat-input"]')!;
const queued = () => host.querySelector('[data-testid="chat-queued"]');

async function type(field: HTMLTextAreaElement, text: string): Promise<void> {
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, "value")!.set!.call(field, text);
    field.dispatchEvent(new Event("input", { bubbles: true }));
  });
}

async function pressEnter(field: HTMLTextAreaElement): Promise<void> {
  await act(async () => {
    field.dispatchEvent(new KeyboardEvent("keydown", { key: "Enter", bubbles: true, cancelable: true }));
  });
}

describe("Enter in the chat box while reading", () => {
  it("queues a message while reading and sends it once reading finishes", async () => {
    const onSend = vi.fn<ComposerProps["onSend"]>(async () => true);
    await render(true, onSend);
    await type(input(), "hello");
    await pressEnter(input());

    expect(onSend).not.toHaveBeenCalled();
    expect(queued()).not.toBeNull();
    expect(queued()?.textContent).toBe("Sends when this chat has loaded.");
    expect(queued()?.getAttribute("aria-live")).toBe("polite");

    await render(false, onSend);

    expect(onSend).toHaveBeenCalledTimes(1);
    expect(onSend.mock.calls[0]?.[0]).toBe("hello");
    expect(queued()).toBeNull();
  });

  it("does nothing on Enter for a blank box while reading", async () => {
    const onSend = vi.fn<ComposerProps["onSend"]>(async () => true);
    await render(true, onSend);
    await pressEnter(input());

    expect(queued()).toBeNull();

    await render(false, onSend);

    expect(onSend).not.toHaveBeenCalled();
    expect(queued()).toBeNull();
  });

  it("drops the queued send when the box is cleared while reading", async () => {
    const onSend = vi.fn<ComposerProps["onSend"]>(async () => true);
    await render(true, onSend);
    await type(input(), "hello");
    await pressEnter(input());

    expect(queued()).not.toBeNull();

    await type(input(), "");

    expect(queued()).toBeNull();

    await render(false, onSend);

    expect(onSend).not.toHaveBeenCalled();
    expect(queued()).toBeNull();
  });

  it("drops the queued send when another conversation is shown before this one is read", async () => {
    const onSend = vi.fn<ComposerProps["onSend"]>(async () => true);
    await render(true, onSend, "thread_a");
    await type(input(), "hello");
    await pressEnter(input());
    expect(queued()).not.toBeNull();

    await render(true, onSend, "thread_b");
    expect(queued()).toBeNull();
    await render(false, onSend, "thread_b");

    expect(onSend).not.toHaveBeenCalled();
    expect(input().value).toBe("hello");
  });

  it("drops the queued send when a new conversation is started before this one is read", async () => {
    const onSend = vi.fn<ComposerProps["onSend"]>(async () => true);
    await render(true, onSend, "thread_a");
    await type(input(), "hello");
    await pressEnter(input());
    await render(false, onSend, null);

    expect(onSend).not.toHaveBeenCalled();
    expect(queued()).toBeNull();
  });
});
