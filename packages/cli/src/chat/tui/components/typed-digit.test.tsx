import { setTimeout as pause } from "node:timers/promises";
import { Text, useInput } from "ink";
import type { ReactElement } from "react";
import { afterEach, describe, expect, it, vi } from "vitest";
import {
  QUESTION_NEW_MS,
  TAPS_HEARD_MS,
  TYPING_STOPS_MS,
  WRITING_OVER_MS,
} from "../consent-gesture.js";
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
    /** One key, and a moment for the screen. */
    press: async (key: string) => {
      view.stdin.write(key);
      await pause(120);
    },
    type: async (text: string, apart: number) => {
      for (const sign of text) {
        view.stdin.write(sign);
        await pause(apart);
      }
    },
  };
}

const TYPED_NOT_CHOSEN = "You were typing, so nothing was chosen. Up or Down, then Enter.";

describe("while a message is being typed", () => {
  it("a 2 goes on in the message, and the card says how the yes for longer is given: the arrow and Enter", async () => {
    const { message, decided, says, asks, type, press } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(QUESTION_NEW_MS + 100);
    await type("2", 100);
    expect(message()).toBe("so I want 2");
    expect(says()).toContain(TYPED_NOT_CHOSEN);
    expect(says()).not.toContain("press 2 again");
    expect(decided()).toEqual([]);
    await pause(TYPING_STOPS_MS); // nobody reads that sentence faster
    await press("\u001b[B"); // from No, which the card marks, to the yes for longer
    await press("\r");
    await vi.waitFor(() => expect(decided()).toEqual(["session"]));
    expect(message()).toBe("so I want 2");
  });

  it("a 1 behind the last word stands on the card, and Enter twice gives the yes", async () => {
    const { message, decided, says, asks, type, press } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(TYPING_STOPS_MS + 200);
    await type("1", KEY_ALONE_MS + 200);
    expect(decided()).toEqual([]);
    expect(says()).toContain(TYPED_NOT_CHOSEN);
    expect(says()).not.toContain("⏎ answers with what you typed");
    await press("\r");
    expect(says()).toContain("Enter again: yes, this one time");
    await pause(QUESTION_NEW_MS + 300);
    expect(decided()).toEqual([]);
    await press("\r");
    await vi.waitFor(() => expect(decided()).toEqual(["once"]));
    expect(message()).toBe("so I want ");
  });

  it("a digit answers alone again when nothing was written for three seconds", async () => {
    const { decided, asks, type } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(WRITING_OVER_MS + 150);
    await type("1", KEY_ALONE_MS + 200);
    expect(decided()).toEqual(["once"]);
  });

  it("a 2 at that time marks the yes for longer, and only an Enter behind it chooses it", async () => {
    const { message, decided, says, asks, type, press } = await chat();
    await type("so I want ", 20);
    asks();
    await pause(WRITING_OVER_MS + 150);
    await type("2", KEY_ALONE_MS + 200);
    expect(says()).toContain("Enter: yes, for exactly this until I close Omega");
    await pause(1_100); // the mark has to stand there for a second
    expect(decided()).toEqual([]);
    await press("\r");
    await vi.waitFor(() => expect(decided()).toEqual(["session"]));
    expect(message()).toBe("so I want ");
  });

  it.each([350, 500, 700])(
    "tapped every %i ms it is heard three seconds after the first press",
    async (apart) => {
      const { decided, asks, type } = await chat();
      await type("so I want ", 20);
      asks();
      await pause(TYPING_STOPS_MS + 200);
      const from = Date.now();
      while (decided().length === 0 && Date.now() - from < 8_000) await type("1", apart);
      expect(decided()).toEqual(["once"]);
      expect(Date.now() - from).toBeGreaterThan(WRITING_OVER_MS);
      expect(Date.now() - from).toBeLessThan(WRITING_OVER_MS + TAPS_HEARD_MS + apart);
    },
  );

  it.each([350, 640])(
    "a year typed one digit every %i ms goes into the message and answers nothing",
    async (apart) => {
      const { message, decided, asks, type } = await chat();
      await type("in the year ", 20);
      asks();
      await pause(TYPING_STOPS_MS + 200);
      await type("2021", apart);
      await pause(KEY_ALONE_MS + 200);
      expect(decided()).toEqual([]);
      expect(message()).toBe("in the year 2021");
    },
  );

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

  // The last word was typed so long before the card that its three seconds end while the message goes on.
  it.each([
    ["12, its 1 in the first moment of the card", REQUEST, "room ", ["1", 1_100, "2"]],
    ["01, its 0 in the first moment of the card", DELETE, "at 0", ["0", 900, "1"]],
    ["a correction in the first moment, then a 1", DELETE, "room 2", ["\u007f", 700, "1"]],
  ] as const)("%s, answers nothing", async (_what, request, text, [first, apart, second]) => {
    const { decided, asks, type } = await chat(request);
    await type(text, 20);
    await pause(WRITING_OVER_MS - 700);
    asks();
    await pause(150);
    await type(first, apart);
    await type(second, KEY_ALONE_MS + 200);
    expect(decided()).toEqual([]);
  });

  it("the same digit again is heard when the first one came before the card could be read", async () => {
    const { decided, asks, type } = await chat();
    await type("room ", 20);
    await pause(WRITING_OVER_MS - 700);
    asks();
    await pause(150);
    await type("1", 1_100);
    await type("1", KEY_ALONE_MS + 200);
    expect(decided()).toEqual(["once"]);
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
    expect(says()).not.toContain("went into your message");
    await type("1", KEY_ALONE_MS + 150);
    expect(decided()).toEqual([]);
    expect(says()).toContain(TYPED_NOT_CHOSEN);
    await pause(WRITING_OVER_MS - KEY_ALONE_MS + 150);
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
