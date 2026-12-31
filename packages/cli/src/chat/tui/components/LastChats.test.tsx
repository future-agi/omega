import { cleanup, render } from "ink-testing-library";
import { afterEach, describe, expect, it } from "vitest";
import type { ChatInCard } from "../last-chats-card.js";
import { insideMargins, marginOf } from "../page.js";
import { defaultTuiTheme } from "../theme.js";
import { Branding } from "./Branding.js";
import { LastChats } from "./LastChats.js";

afterEach(cleanup);

const CHATS: readonly ChatInCard[] = [
  {
    id: "a",
    name: "why is the checkout so slow?",
    wasCutOff: false,
    size: "6 messages",
    when: "yesterday",
  },
  { id: "b", name: "write a test", wasCutOff: true, size: "2 messages", when: "Tuesday" },
  { id: "c", name: "", wasCutOff: false },
];
const drawn = (marked?: number) =>
  (
    render(
      <LastChats
        theme={defaultTuiTheme}
        columns={100}
        chats={CHATS}
        total={41}
        marked={marked}
        isAiry
      />,
    ).lastFrame() ?? ""
  )
    .split("\n")
    .map((row) => row.trim().replace(/ {2,}/gu, " | "));

describe("the last chats beside the large star", () => {
  it("have two rows each: the name with its day, below it what is known of it", () => {
    expect(drawn()).toEqual([
      "Recent chats",
      "",
      "why is the checkout so slow? | yesterday",
      "6 messages",
      "write a test | Tuesday",
      "not finished",
      "a chat without a name",
      "",
      "",
      "All 41 chats",
      "",
      "Down: open one of them",
    ]);
  });

  it("keep every row in its place while the mark moves", () => {
    for (const marked of [0, 1, 2, 3]) {
      const rows = drawn(marked);
      expect(rows).toHaveLength(12);
      expect(rows.filter((row) => row.startsWith("❯"))).toHaveLength(1);
      expect(rows.map((row) => row.replace(/^❯ /u, "")).slice(0, 11)).toEqual(drawn().slice(0, 11));
    }
  });
});

describe("the last chats beside the small star", () => {
  it("show their whole day in every window, where the words of the page end", () => {
    for (let columns = 75; columns <= 100; columns += 1) {
      const { lastFrame, unmount } = render(
        <Branding
          theme={defaultTuiTheme}
          cwd="/here"
          columns={columns}
          picture={{
            look: "drawing",
            show: "stands",
            phase: "rests",
            version: "1.0.0",
            rows: 30,
            isOwnScreen: true,
          }}
          card={<LastChats theme={defaultTuiTheme} chats={CHATS} total={3} />}
        />,
      );
      const row = (lastFrame() ?? "").split("\n").find((line) => line.includes("yesterday"));
      expect(row?.trimEnd().length, `${columns} columns`).toBe(
        marginOf(columns) + insideMargins(columns),
      );
      unmount();
    }
  });
});
