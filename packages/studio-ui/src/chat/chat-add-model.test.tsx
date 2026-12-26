// @vitest-environment jsdom
// A reply that failed for its model's key offers Add a model in the chat: with a key given, the same message is answered again.
import { act } from "react";
import { createRoot, type Root } from "react-dom/client";
import { afterEach, expect, it, vi } from "vitest";
import type { StudioChatMessage } from "@omega/studio-protocol/client";
import { ModelGateContext, type ModelGate } from "../add-model/useModelGate.js";
import { ConnectionProvider } from "../connection/ConnectionProvider.js";
import { StudioConnection } from "../connection/connection.js";
import { Transcript } from "./Transcript.js";

const REFUSED =
  "OpenAI refused the key (401: That key has expired). Set OPENAI_API_KEY to a valid key and run again. See https://docs.futureagi.com/x.";
const MISSING =
  "No API key for openai. Set OPENAI_API_KEY and run again. See https://docs.futureagi.com/x.";

let root: Root | undefined;
let host: HTMLElement | undefined;
afterEach(() => {
  act(() => root?.unmount());
  host?.remove();
});

const reply = (runId: string, error: string | null) => [
  { role: "user", turn: `t-${runId}`, text: "Where is my order?" },
  {
    role: "agent",
    turn: `t-${runId}`,
    runId,
    status: error === null ? "succeeded" : "failed",
    text: error === null ? "It ships Thursday." : "",
    error,
    toolCalls: [],
  },
];

async function chat(
  messages: readonly object[],
  gate: ModelGate["addModel"],
  { actions = true } = {},
) {
  const onRetry = vi.fn();
  host = document.body.appendChild(document.createElement("div"));
  root = createRoot(host);
  await act(async () => {
    root!.render(
      <ConnectionProvider connection={new StudioConnection("http://127.0.0.1:4190", undefined)}>
        <ModelGateContext.Provider value={{ beforeSend: undefined, addModel: gate }}>
          <Transcript
            messages={messages as unknown as readonly StudioChatMessage[]}
            navigation={messages.map(() => ({ choices: [], index: 0 }))}
            title="Support"
            entryId="support"
            loading={false}
            showTools={false}
            actions={actions}
            onChoose={() => undefined}
            onEdit={() => undefined}
            onRetry={onRetry}
          />
        </ModelGateContext.Provider>
      </ConnectionProvider>,
    );
  });
  return {
    onRetry,
    buttons: () => [...host!.querySelectorAll<HTMLButtonElement>('[data-testid="chat-add-model"]')],
  };
}
const press = (button: HTMLButtonElement) =>
  act(async () => {
    button.click();
    await Promise.resolve();
  });

it.each([
  ["refused", REFUSED],
  ["missing", MISSING],
])("a %s key: the sheet for this agent, then the same message again", async (_name, error) => {
  const addModel = vi.fn(async () => true);
  const { onRetry, buttons } = await chat(reply("run-1", error), addModel);
  expect(buttons().map((button) => button.textContent)).toEqual(["Add a model"]);
  await press(buttons()[0]!);
  expect(addModel).toHaveBeenCalledWith({ id: "support", label: "Support" });
  expect(onRetry).toHaveBeenCalledWith("run-1");
});

it("the sheet closed without a key runs nothing, and a need that cannot be read is said", async () => {
  const { onRetry, buttons } = await chat(reply("run-1", REFUSED), async () => false);
  await press(buttons()[0]!);
  expect(onRetry).not.toHaveBeenCalled();
  expect(buttons()[0]!.disabled).toBe(false);
  act(() => root!.unmount());
  host!.remove();
  const failed = await chat(reply("run-1", REFUSED), async () => {
    throw new Error("no answer");
  });
  await press(failed.buttons()[0]!);
  expect(host!.querySelector('[role="alert"]')?.textContent).toBe(
    "omega dev did not say what this agent needs: no answer",
  );
  expect(failed.onRetry).not.toHaveBeenCalled();
});

it("only the newest reply offers it, never another failure, a server that takes no key, or while a reply is written", async () => {
  const shown = async (...args: Parameters<typeof chat>) => {
    const count = (await chat(...args)).buttons().length;
    act(() => root!.unmount());
    host!.remove();
    return count;
  };
  const yes = async () => true;
  expect(await shown([...reply("run-1", REFUSED), ...reply("run-2", null)], yes)).toBe(0);
  expect(await shown([...reply("run-1", REFUSED), ...reply("run-2", REFUSED)], yes)).toBe(1);
  expect(await shown(reply("run-1", "The order service refused the connection."), yes)).toBe(0);
  expect(await shown(reply("run-1", REFUSED), undefined)).toBe(0);
  expect(await shown(reply("run-1", REFUSED), yes, { actions: false })).toBe(0);
});
