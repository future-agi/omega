import { setTimeout as pause } from "node:timers/promises";
import { Text, useInput } from "ink";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import { QUESTION_NEW_MS } from "../consent-gesture.js";
import { createTrackedInkRenderer } from "../ink-test-renderer.test-helper.js";
import { noAnswerBefore } from "../prompt-ready.test-helper.js";
import { answeredWithKey } from "../terminal-input-guard.js";
import { defaultTuiTheme } from "../theme.js";
import type { TuiApprovalRequest } from "../types.js";
import { KEY_ALONE_MS } from "../typing-pause.js";
import { useTerminalInputGuard } from "../use-terminal-input-guard.js";
import { ApprovalOverlay } from "./ApprovalOverlay.js";

/** A card comes while somebody types: no digit answers by accident, none is lost, and the card says how it is answered. */
vi.setConfig({ testTimeout: 20_000 });
const { render, cleanup } = createTrackedInkRenderer();
afterEach(() => {
  cleanup();
  noAnswerBefore();
});

const REQUEST: TuiApprovalRequest = {
  id: "req-1",
  command: "npm test",
  risk: "high",
  fromLocalGate: true,
};
/** What nobody can take back. */
const DELETE: TuiApprovalRequest = { ...REQUEST, command: "rm notes.md", factor: "file_delete" };

function MessageLine({ onText }: { readonly onText: (text: string) => void }): ReactElement {
  useInput((text) => onText(text));
  return <Text>message</Text>;
}

/** The chat: its guard stands in front of all keys, and a card takes the place of the message line. */
function Chat({
  asks,
  request,
  ...rest
}: {
  readonly asks: boolean;
  readonly request: TuiApprovalRequest;
  readonly onText: (text: string) => void;
  readonly draft: () => string;
  readonly onDecide: (decision: string) => void;
}): ReactElement {
  useTerminalInputGuard({ exitWindowMs: 1_000, onExit: () => undefined });
  return asks ? (
    <ApprovalOverlay
      theme={defaultTuiTheme}
      request={request}
      columns={90}
      rows={40}
      onDecide={rest.onDecide}
      onStrayInput={rest.onText}
      draft={rest.draft}
    />
  ) : (
    <MessageLine onText={rest.onText} />
  );
}

async function chat(request = REQUEST) {
  let message = "";
  const onDecide = vi.fn();
  const element = (asks: boolean) => (
    <Chat
      asks={asks}
      request={request}
      onText={(text) => {
        message += text;
      }}
      draft={() => message}
      onDecide={onDecide}
    />
  );
  const view = render(element(false));
  await pause(50);
  return {
    message: () => message,
    decided: () => onDecide.mock.calls.map(([decision]) => decision),
    says: () => (view.lastFrame() ?? "").replace(/\s+/gu, " "),
    asks: () => view.rerender(element(true)),
    type: async (text: string, apart: number) => {
      for (const sign of text) {
        view.stdin.write(sign);
        await pause(apart);
      }
    },
  };
}

describe("while a message is being typed", () => {
  it("a digit goes on in the message, the card says so, and the same digit again answers", async () => {
    const { message, decided, says, asks, type } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(QUESTION_NEW_MS + 100);
    await type("2", 100);
    expect(message()).toBe("so I want 2");
    expect(says()).toContain("2 went into your message: press 2 again");
    await pause(1_000);
    expect(says()).toContain("2 went into your message: press 2 again");
    expect(decided()).toEqual([]);
    await type("2", KEY_ALONE_MS + 150);
    expect(decided()).toEqual(["session"]);
    expect(message()).toBe("so I want 2");
  });

  it.each([350, 500, 700])("pressed every %i ms it is heard", async (apart) => {
    const { decided, asks, type } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(QUESTION_NEW_MS + 100);
    await type(apart === 350 ? "111" : "11", apart);
    await pause(KEY_ALONE_MS + 100);
    expect(decided()).toEqual(["once"]);
  });

  it("a sentence stays whole and answers nothing", async () => {
    const { message, decided, asks, type } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(50);
    await type("22 files and 1 test", 380);
    await pause(KEY_ALONE_MS + 100);
    expect(message()).toBe("so I want 22 files and 1 test");
    expect(decided()).toEqual([]);
  });

  it("at a card for what cannot be taken back every digit is text until the person pauses", async () => {
    const { message, decided, says, asks, type } = await chat(DELETE);
    await type("so I want ", 20);
    asks();
    await pause(QUESTION_NEW_MS + 100);
    await type("11", 520);
    await pause(KEY_ALONE_MS + 200);
    expect(decided()).toEqual([]);
    expect(message()).toBe("so I want 11");
    expect(says()).not.toContain("press 1 again");
    await type("1", KEY_ALONE_MS + 150);
    expect(decided()).toEqual(["once"]);
    expect(message()).toBe("so I want 11");
  });
});

describe("a digit that is tapped", () => {
  it.each([
    ["is heard 0.4 seconds after the last press", REQUEST, ["once"]],
    ["keeps its whole pause at a card for what cannot be taken back", DELETE, []],
  ])("%s", async (_what, request, soon) => {
    const { decided, asks, type } = await chat(request);
    asks();
    await pause(1_000);
    await type("1", 500);
    await type("1", 550);
    expect(decided()).toEqual(soon);
    await pause(350);
    expect(decided()).toEqual(["once"]);
  });
});

describe("a digit that waits to be alone", () => {
  it("does not answer when the sentence goes on that began before the card could be read", async () => {
    const { message, decided, asks, type } = await chat();
    asks();
    await pause(80);
    await type("22 files", 310);
    await pause(KEY_ALONE_MS + 100);
    expect(decided()).toEqual([]);
    expect(message()).toBe("22 files");
  });

  it("is taken back by another digit that comes too early itself", async () => {
    const { decided, says, asks, type } = await chat();
    answeredWithKey("1");
    asks();
    await pause(QUESTION_NEW_MS + 60);
    await type("2", 150);
    await type("1", 50);
    expect(says()).toContain("press 1 again");
    await pause(KEY_ALONE_MS + 200);
    expect(decided()).toEqual([]);
    await type("1", KEY_ALONE_MS + 150);
    expect(decided()).toEqual(["once"]);
  });
});
