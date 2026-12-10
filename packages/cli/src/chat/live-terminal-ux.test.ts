import { describe, expect, it } from "vitest";
import {
  buildChatLiveTerminalUxReceipt,
  formatLiveTerminalUxOneLine
} from "./live-terminal-ux.js";

describe("live terminal UX metadata", () => {
  it("describes the shippable terminal chat chrome without backend delivery wiring", () => {
    const receipt = buildChatLiveTerminalUxReceipt("/live-terminal-ux");

    expect(receipt).toMatchObject({
      protocol: "omega-chat-live-terminal-ux/v0",
      sourceCommand: "/live-terminal-ux",
      status: "visible",
      visibleChrome: {
        activityLine: {
          visibility: "transient",
          render: "single-terminal-row",
          clearsBeforeStreamingText: true
        },
        statusline: {
          visibility: "persistent",
          text: "status=<queued|running|streaming|retrying|blocked>"
        },
        queueChip: {
          visibility: "persistent",
          text: "queue=<total>/<next-turn>next/<after-turn>cmd"
        }
      },
      activeTurn: {
        activityLine: "transient-single-row",
        statuslineVisibility: "persistent",
        queueChipVisibility: "persistent"
      },
      streaming: {
        clearsActivityLineBeforeText: true,
        firstTextAction: "clear-transient-activity-line",
        duplicateStreamedText: false
      },
      deterministic: {
        source: "local-chat-loop-state",
        transitionTable: "stateTransitions",
        backendDelivery: "hidden"
      },
      deliveryBoundary: {
        messaging: "hidden",
        appDelivery: "hidden",
        liveDeliveryChecked: false,
        oauthStarted: false,
        browserOpened: false,
        network: false
      }
    });
    expect(receipt.recovery.cards.map((card) => card.state)).toEqual(["failed", "interrupted"]);
    expect(receipt.recovery.cards).toEqual(expect.arrayContaining([
      expect.objectContaining({
        state: "failed",
        card: "failed-turn-recovery",
        automaticReplay: false,
        primaryCommand: "/retry --json"
      }),
      expect.objectContaining({
        state: "interrupted",
        card: "interrupted-turn-recovery",
        automaticReplay: false,
        primaryCommand: "/retry --json"
      })
    ]));
    expect(receipt.stateTransitions).toEqual(expect.arrayContaining([
      expect.objectContaining({
        event: "answer-delta",
        render: "clear-transient-activity-line-before-text"
      }),
      expect.objectContaining({
        event: "turn-failed",
        to: "failed",
        render: "clear-activity-line-and-show-failed-recovery-card"
      }),
      expect.objectContaining({
        event: "interrupt",
        to: "interrupted",
        render: "clear-activity-line-and-show-interrupted-recovery-card"
      })
    ]));
    expect(receipt.next).not.toContain("/connect");
    expect(receipt.next).not.toContain("/handoff --json");
  });

  it("formats the visible live terminal contract in one line", () => {
    const receipt = buildChatLiveTerminalUxReceipt("/status --json");
    const formatted = formatLiveTerminalUxOneLine(receipt);

    expect(formatted).toContain("loading waiting -> thinking -> tool -> composing -> retrying -> blocked");
    expect(formatted).toContain("activity transient visible");
    expect(formatted).toContain("statusline persistent status=<queued|running|streaming|retrying|blocked>");
    expect(formatted).toContain("queue chip persistent queue=<total>/<next-turn>next/<after-turn>cmd");
    expect(formatted).toContain("stream clear-transient-activity-line");
    expect(formatted).toContain("recovery cards failed/interrupted; auto replay=false");
    expect(formatted).toContain("transitions local-chat-loop-state deterministic");
    expect(formatted).toContain("delivery backend/app hidden");
    expect(formatted).not.toContain("/connect");
    expect(formatted).not.toContain("/channels");
    expect(formatted).not.toContain("/notifications");
  });
});
