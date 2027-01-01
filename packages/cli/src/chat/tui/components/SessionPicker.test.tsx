import { describe, expect, it, vi } from "vitest";
import { Box } from "ink";
import { render } from "ink-testing-library";
import { SessionPicker, relativeAge, sessionPickerRowTexts, shortSessionId, sessionIdLabels } from "./SessionPicker.js";
import { splitPickerChunk } from "../picker-input.js";
import { defaultTuiTheme } from "../theme.js";
import { PASTE_STALE_MS } from "../terminal-input-guard.js";
import type { ChatSessionSummary } from "../../session-controls.js";
import { rowsInFrame } from "./list-frame.test-helper.js";

const NOW = Date.parse("2026-06-23T12:00:00Z");
const sessions: readonly ChatSessionSummary[] = [
  { id: "a3f9c2d1e0", turns: 12, createdAt: "2026-06-23T10:00:00Z", current: true },
  { id: "7b1e04aa90", turns: 1, createdAt: "2026-06-22T09:00:00Z", current: false },
  { id: "0c52aa3315", turns: 28, createdAt: "2026-06-20T12:00:00Z", current: false }
];

describe("relativeAge (pure)", () => {
  it("formats recent → day-scale ages", () => {
    expect(relativeAge("2026-06-23T11:59:30Z", NOW)).toBe("just now");
    expect(relativeAge("2026-06-23T11:30:00Z", NOW)).toBe("30m ago");
    expect(relativeAge("2026-06-23T10:00:00Z", NOW)).toBe("2h ago");
    expect(relativeAge("2026-06-22T12:00:00Z", NOW)).toBe("yesterday");
    expect(relativeAge("2026-06-20T12:00:00Z", NOW)).toBe("3d ago");
  });
  it("returns '' for an unparseable timestamp", () => {
    expect(relativeAge("not-a-date", NOW)).toBe("");
  });
});

describe("sessionIdLabels — no two rows may read the same", () => {
  // REGRESSION GUARD for a defect found by driving a live multi-chat session, not by reading code.
  // The resume picker rendered:
  //     1. chat-mt1 - 1 turn - just now  * current
  //     2. chat-mt1 - 1 turn - just now
  // Two sessions, identical labels, on the surface whose only job is telling them apart. Chat ids
  // are `chat-` plus a time-ordered suffix, so a fixed 8-character cut spends five characters on a
  // constant prefix and the rest on a shared time bucket.
  it("widens past 8 characters when a fixed cut would collide", () => {
    const labels = sessionIdLabels(["chat-mt1zmw90", "chat-mt1zmxab"]);
    expect(new Set(labels).size).toBe(2);
    expect(labels[0]).not.toBe(labels[1]);
    // Each label must still be a real prefix of its own id — never a renamed or invented one.
    expect("chat-mt1zmw90".startsWith(String(labels[0]))).toBe(true);
    expect("chat-mt1zmxab".startsWith(String(labels[1]))).toBe(true);
  });

  it("stays at 8 characters when 8 already separates them", () => {
    const labels = sessionIdLabels(["a3f9c2d1e0f5", "b7e2d4a6c1b8"]);
    expect(labels).toEqual(["a3f9c2d1", "b7e2d4a6"]);
  });

  it("does not invent a difference between two genuinely equal ids", () => {
    // Honest failure: the duplication is in the data, so the rendering must not paper over it.
    expect(sessionIdLabels(["chat-same", "chat-same"])).toEqual(["chat-same", "chat-same"]);
  });

  it("handles the empty and single cases", () => {
    expect(sessionIdLabels([])).toEqual([]);
    expect(sessionIdLabels(["chat-onlyone"])).toEqual(["chat-onl"]);
  });
});

describe("shortSessionId", () => {
  it("truncates long ids to 8 chars", () => {
    expect(shortSessionId("a3f9c2d1e0f5")).toBe("a3f9c2d1");
    expect(shortSessionId("a3f9c2d1e0f5")).toHaveLength(8);
    expect(shortSessionId("a3f9c2d1")).toBe("a3f9c2d1");
    expect(shortSessionId("a3f9c2")).toBe("a3f9c2");
    expect(shortSessionId("short")).toBe("short");
  });
});

describe("SessionPicker (render + keys)", () => {
  it("lists sessions with turns, age and the current marker", () => {
    const { lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={() => {}} onCancel={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Open a saved chat");
    expect(frame).toContain("this chat · 12 messages");
    expect(frame).toMatch(/yesterday · 1 message *\n/u);
    expect(frame).not.toContain("7b1e04aa"); // an id stands only where two rows would read alike
  });

  it("Enter resumes the highlighted session (the newest one that is not current)", async () => {
    const onResume = vi.fn();
    const { stdin } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={onResume} onCancel={() => {}} />
    );
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("7b1e04aa90"));
  });

  it("digit quick-picks; Esc cancels", async () => {
    const onResume = vi.fn();
    const onCancel = vi.fn();
    const { stdin } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={onResume} onCancel={onCancel} />
    );
    stdin.write("2");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("0c52aa3315"));
    stdin.write(String.fromCharCode(27));
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalled());
  });

  it("shows an empty state when there are no sessions", () => {
    const { lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={[]} now={NOW} onResume={() => {}} onCancel={() => {}} />
    );
    expect(lastFrame() ?? "").toContain("no saved chats");
  });

  it("renders the persisted /title on its row (QA #9)", () => {
    const titled: readonly ChatSessionSummary[] = [
      { id: "a3f9c2d1e0", turns: 2, createdAt: "2026-06-23T10:00:00Z", current: false, title: "Fix payment bug" }
    ];
    const { lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={titled} now={NOW} onResume={() => {}} onCancel={() => {}} />
    );
    expect(lastFrame() ?? "").toContain("Fix payment bug");
  });

  it("shows 20 rows of a long list, says so, and tells rows apart that read alike (QA #18)", () => {
    const many: readonly ChatSessionSummary[] = Array.from({ length: 35 }, (_, i) => ({
      id: `sess${String(i + 1).padStart(2, "0")}xx`,
      turns: 1,
      createdAt: "2026-06-23T10:00:00Z",
      current: false
    }));
    const { lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={many} now={NOW} onResume={() => {}} onCancel={() => {}} />
    );
    const frame = lastFrame() ?? "";
    expect(frame).toMatch(/Open a saved chat +1 to 20 of 35/u);
    expect((frame.match(/sess\d{2}xx/g) ?? []).length).toBe(20);
  });

  it("typing filters by id and title; enter resumes the filtered match", async () => {
    const withTitles: readonly ChatSessionSummary[] = [
      { id: "aaaa111100", turns: 1, createdAt: "2026-06-23T10:00:00Z", current: false, title: "payments work" },
      { id: "bbbb222200", turns: 1, createdAt: "2026-06-22T10:00:00Z", current: false, title: "docs pass" },
      { id: "cccc333300", turns: 1, createdAt: "2026-06-21T10:00:00Z", current: false }
    ];
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={withTitles} now={NOW} onResume={onResume} onCancel={() => {}} />
    );
    stdin.write("p");
    stdin.write("a");
    stdin.write("y");
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("Search: pay");
      expect(frame).toContain("payments work");
      expect(frame).not.toContain("docs pass");
    });
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("aaaa111100"));
  });

  it("backspace clears the filter back to the full list", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={onResume} onCancel={() => {}} />
    );
    stdin.write("z");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Nothing found"));
    stdin.write("\u007f"); // backspace
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).not.toContain("Nothing found");
      expect(frame).toContain("yesterday");
    });
  });
});

describe("SessionPicker, the end of a search", () => {
  it("Esc and Ctrl+U end the search first, and only the next Esc closes the list", async () => {
    const onCancel = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={() => {}} onCancel={onCancel} />
    );
    for (const end of ["\u001b", "\u0015"]) {
      stdin.write("zz");
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain('Nothing found for "zz".'));
      stdin.write(end);
      await vi.waitFor(() => expect(lastFrame() ?? "").toContain("yesterday"));
      expect(onCancel).not.toHaveBeenCalled();
    }
    stdin.write("\u001b");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });
});

describe("SessionPicker, words that were said in a chat", () => {
  it("finds the chat by them, shows the words without the signs of Markdown, and Enter opens it", async () => {
    const onResume = vi.fn();
    const searchInside = vi.fn(async (words: string) => new Map(words === "parsnip" ? [["7b1e04aa90", "**The** `parsnip` cart asks for every price."]] : []));
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} columns={140} onResume={onResume} onCancel={() => {}} searchInside={searchInside} />
    );
    stdin.write("parsnip");
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Looking through what was said"));
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: parsnip▏ {2,}1 found/u));
    expect(lastFrame() ?? "").toContain("The parsnip cart asks for every price.");
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("7b1e04aa90"));
  });
});

describe("SessionPicker mouse (W4-03 / C1 clicked row)", () => {
  const WHEEL_DOWN = "\x1b[<65;1;1M";
  const WHEEL_UP = "\x1b[<64;1;1M";
  const clickAt = (stdin: { write: (s: string) => void }, row1Based: number, frameHeight: number): void => {
    stdin.write(`\x1b[<0;20;${row1Based}M`);
    stdin.write(`\x1b[${frameHeight + 1};1R`);
  };

  it("a left-click opens the clicked session, not the marked one, and clicking beside rows does nothing", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={onResume} onCancel={() => {}} />
    );
    const lines = (lastFrame() ?? "").split("\n");
    const row0 = lines.findIndex((line) => line.includes("yesterday"));
    const row1 = lines.findIndex((line) => line.includes("3d ago"));
    expect(row0).toBeGreaterThan(0);
    expect(row1).toBe(row0 + 1);

    // Click beside rows (on title line): does nothing
    clickAt(stdin, 1, lines.length);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onResume).not.toHaveBeenCalled();

    // Row 0 is highlighted, but clicking row 1 opens row 1 directly (not row 0!)
    clickAt(stdin, row1 + 1, lines.length);
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("0c52aa3315"));
  });

  it("ignores clicks in the left or right margins at 221 columns and opens only clicks inside the card", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} columns={221} onResume={onResume} onCancel={() => {}} />
    );
    const lines = (lastFrame() ?? "").split("\n");
    const row1 = lines.findIndex((line) => line.includes("3d ago"));
    expect(row1).toBeGreaterThan(0);

    const clickColRow = (col1Based: number, row1Based: number): void => {
      stdin.write(`\x1b[<0;${col1Based};${row1Based}M`);
      stdin.write(`\x1b[${lines.length + 1};1R`);
    };

    clickColRow(1, row1 + 1);
    clickColRow(200, row1 + 1);
    await new Promise((resolve) => setTimeout(resolve, 30));
    expect(onResume).not.toHaveBeenCalled();

    clickColRow(60, row1 + 1);
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("0c52aa3315"));
  });

  it("the wheel moves the highlight cleanly and clamps at top", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={onResume} onCancel={() => {}} />
    );
    stdin.write(WHEEL_UP); // already at the top — stays on row 0
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯.*yesterday/));
    stdin.write(WHEEL_DOWN); // row 0 → row 1
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/❯.*3d ago/));
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("0c52aa3315"));
  });

  it("does NOT type the raw mouse escape sequence into the type-to-filter buffer", async () => {
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={() => {}} onCancel={() => {}} />
    );
    stdin.write(WHEEL_DOWN);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastFrame() ?? "").not.toContain("Search:");
  });
});

describe("SessionPicker Ctrl+E peek (W2-09)", () => {
  const CTRL_E = String.fromCharCode(5); // ^E — ink maps it to (input "e", key.ctrl)

  it("shows the highlighted session's last lines from its persisted transcript, and toggles off", async () => {
    const loadPeek = vi.fn(async (_id: string) => [
      { role: "user", text: "please fix the parser" },
      { role: "assistant", text: "parser fixed, tests green" }
    ]);
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={() => {}} onCancel={() => {}} loadPeek={loadPeek} />
    );
    stdin.write(CTRL_E);
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toContain("How this chat ends:");
      expect(frame).toContain("you › please fix the parser");
      expect(frame).toContain("omega › parser fixed, tests green");
    });
    expect(loadPeek).toHaveBeenCalledWith("7b1e04aa90");
    stdin.write(CTRL_E); // second press on the same session closes the peek
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("How this chat ends:"));
  });

  it("shows an honest empty-transcript line when the session has nothing saved", async () => {
    const loadPeek = vi.fn(async () => []);
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={() => {}} onCancel={() => {}} loadPeek={loadPeek} />
    );
    stdin.write(CTRL_E);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("Nothing is saved in it yet."));
  });

  it("without loadPeek the key does nothing", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(
      <SessionPicker theme={defaultTuiTheme} sessions={sessions} now={NOW} onResume={onResume} onCancel={() => {}} />
    );
    stdin.write(CTRL_E);
    await new Promise((resolve) => setTimeout(resolve, 20));
    expect(lastFrame() ?? "").not.toContain("How this chat ends:");
    expect(onResume).not.toHaveBeenCalled();
  });
});

/**
 * TUI-B04 X31 (audit PAR-09, PWR-15). The picker opened on the current session even when it was an
 * empty launch, so Enter "resumed" it ("Restored 0 turn(s)"); rows read `chat-47e · 0 turns`, never
 * what a session was about; a filter sent as one chunk (a paste, or fast typing) was dropped; and Esc
 * after a Ctrl+E peek closed the whole picker. F31 ("Enter on open never switches away") is reversed
 * here on purpose (spec PWR-15): the current session is listed last and the highlight starts on the
 * most recently active OTHER session, so Enter on open switches to the one you were in before.
 */
describe("resume picker rows say what each session was about (TUI-B04 X31)", () => {
  const AT = Date.parse("2026-10-24T10:10:00Z");
  // The audit's h3-picker store: a 2-turn session, a 1-turn session, then the empty current launch.
  const audit: readonly ChatSessionSummary[] = [
    { id: "chat-47e1c0de-0000", turns: 0, createdAt: "2026-10-24T10:09:50Z", current: true },
    { id: "chat-0ca2beef-0000", turns: 1, createdAt: "2026-10-24T10:09:00Z", updatedAt: "2026-10-24T10:09:40Z", current: false, firstMessage: "launch planning for the beta" },
    { id: "chat-3e9f0123-0000", turns: 2, createdAt: "2026-10-24T10:07:00Z", updatedAt: "2026-10-24T10:08:00Z", current: false, firstMessage: "first question about the retry policy" }
  ];
  const rowLines = (frame: string): string[] => rowsInFrame(frame).filter((line) => /\d+ messages?/.test(line));

  it("a row says what the chat was about, and dim beside it when and how long; an empty start is not listed", () => {
    const { lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} columns={80} onResume={() => {}} onCancel={() => {}} />);
    const frame = lastFrame() ?? "";
    const rows = rowLines(frame);
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/^❯ launch planning for the beta\s+just now · 1 message$/);
    expect(rows[1]).toMatch(/^first question about the retry policy {2}2m ago · 2 messages$/);
    expect(frame).not.toContain("chat-47e");
    expect(frame).not.toContain("0 messages");
    expect(frame).not.toContain("this chat");
  });

  it("Enter on open resumes the newest other session, never the empty current one", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("chat-0ca2beef-0000"));
    expect(onResume).not.toHaveBeenCalledWith("chat-47e1c0de-0000");
  });

  it("a current session with turns is listed last, marked, and the highlight starts on the first other row", () => {
    const withTurns = audit.map((s) => (s.current ? { ...s, turns: 3, updatedAt: "2026-10-24T10:09:55Z", firstMessage: "the session I am in" } : s));
    const { lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={withTurns} now={AT} columns={100} onResume={() => {}} onCancel={() => {}} />);
    const rows = rowLines(lastFrame() ?? "");
    expect(rows).toHaveLength(3);
    expect(rows[0]).toContain("❯");
    expect(rows[0]).toContain("launch planning for the beta");
    expect(rows[2]).toContain("the session I am in");
    expect(rows[2]).toContain("this chat");
    expect(rows[2]).not.toContain("❯");
  });

  it("orders by last activity: an older session continued a moment ago comes first", () => {
    const continued: readonly ChatSessionSummary[] = [
      { id: "chat-aaaa1111", turns: 1, createdAt: "2026-10-24T10:00:00Z", updatedAt: "2026-10-24T10:00:30Z", current: false, firstMessage: "created most recently" },
      { id: "chat-bbbb2222", turns: 6, createdAt: "2026-10-20T10:00:00Z", updatedAt: "2026-10-24T10:09:30Z", current: false, firstMessage: "older but active again" }
    ];
    const { lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={continued} now={AT} onResume={() => {}} onCancel={() => {}} />);
    const rows = rowLines(lastFrame() ?? "");
    expect(rows[0]).toContain("older but active again");
    expect(rows[0]).toContain("just now");
    expect(rows[1]).toContain("created most recently");
  });

  it("a long first message is cut with an ellipsis and no row wraps at 80 columns", () => {
    const long: readonly ChatSessionSummary[] = [
      { id: "chat-long0001", turns: 12, createdAt: "2026-10-24T10:00:00Z", current: false, firstMessage: "please go through every failing test in the payments package and explain each one before fixing anything" }
    ];
    // An 80-column terminal: the picker gets 80 cells, as under the App at 80x24.
    const { lastFrame } = render(
      <Box width={80}><SessionPicker theme={defaultTuiTheme} sessions={long} now={AT} columns={80} onResume={() => {}} onCancel={() => {}} /></Box>
    );
    const frame = lastFrame() ?? "";
    const rows = rowLines(frame);
    // One line for the one chat: the cut message, the age and the number of messages all on it.
    expect(rows).toHaveLength(1);
    expect(rows[0]).toContain("please go through every failing test");
    expect(rows[0]).toContain("…");
    expect(rows[0]).toContain("10m ago · 12 messages");
    for (const line of frame.split("\n")) {
      expect(Array.from(line.trimEnd()).length).toBeLessThanOrEqual(80);
    }
  });

  it("a /title replaces the first message on its row", () => {
    const titled: readonly ChatSessionSummary[] = [
      { id: "chat-titled01", turns: 2, createdAt: "2026-10-24T10:00:00Z", current: false, title: "Fix payment bug", firstMessage: "the payments test fails" }
    ];
    const { lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={titled} now={AT} onResume={() => {}} onCancel={() => {}} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("Fix payment bug");
    expect(frame).not.toContain("the payments test fails");
  });

  it("a chat that went on to something else says both, and is found by both", async () => {
    const evening: readonly ChatSessionSummary[] = [
      { id: "chat-evening1", turns: 3, createdAt: "2026-10-24T10:00:00Z", current: false, firstMessage: "create me a game like gta", lastMessage: "now please make a page with a quiz about notes" },
      { id: "chat-same0001", turns: 2, createdAt: "2026-10-24T09:00:00Z", current: false, firstMessage: "fix the login", lastMessage: "fix the login" },
      { id: "chat-titled01", turns: 2, createdAt: "2026-10-24T08:00:00Z", current: false, title: "Payments", firstMessage: "the payments test fails", lastMessage: "write the release notes" }
    ];
    const wide = rowLines(render(<SessionPicker theme={defaultTuiTheme} sessions={evening} now={AT} columns={106} onResume={() => {}} onCancel={() => {}} />).lastFrame() ?? "");
    expect(wide[0]).toMatch(/^❯ create me a game like gta, last: now please make a page wit[\w ]*…\s+10m ago · 3 messages$/);
    expect(wide[1]).toMatch(/^fix the login\s+1h ago · 2 messages$/);
    expect(wide[2]).toMatch(/^Payments, last: write the release notes\s+2h ago · 2 messages$/);
    // In a narrow window the row says what the row "Last chat" at the start says.
    const narrow = render(<SessionPicker theme={defaultTuiTheme} sessions={evening} now={AT} columns={40} onResume={() => {}} onCancel={() => {}} />).lastFrame() ?? "";
    expect(narrow).toMatch(/❯ now please make a/);
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={evening} now={AT} columns={106} onResume={() => {}} onCancel={() => {}} />);
    stdin.write("quiz");
    await vi.waitFor(() => expect(lastFrame()).toContain("1 found"));
  });

  const about = (id: string, firstMessage: string, more: Partial<ChatSessionSummary> = {}): ChatSessionSummary =>
    ({ id, turns: 1, createdAt: "2026-10-24T10:00:00Z", current: false, firstMessage, ...more });

  it("finds the words of a search in any order, and Esc shows all chats again before it closes the list", async () => {
    const onCancel = vi.fn();
    const chats = [about("chat-a0000001", "fix the login page"), about("chat-b0000001", "write the login tests")];
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={chats} now={AT} columns={110} onResume={() => {}} onCancel={onCancel} />);
    expect(lastFrame()).toContain("Type to search");
    stdin.write("page fix");
    await vi.waitFor(() => expect(lastFrame()).toMatch(/Search: page fix▏ {2,}1 found/u));
    stdin.write("\u001b");
    await vi.waitFor(() => expect(lastFrame()).toContain("write the login tests"));
    expect(onCancel).not.toHaveBeenCalled();
    await new Promise((resolve) => setTimeout(resolve, 60));
    stdin.write("\u001b");
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });

  it("shows the chats in which something was said below those that are called so, and Enter opens one", async () => {
    const onResume = vi.fn();
    const searchInside = vi.fn(async (words: string) => new Map(words === "giraffe" ? [["chat-b0000001", "...a small shop: src/cart.js adds up prices, and the giraffe helper checks it."], ["chat-a0000001", "a giraffe"]] : []));
    const chats = [about("chat-a0000001", "draw a giraffe"), about("chat-b0000001", "what is in tax.js?"), about("chat-c0000001", "fix the login")];
    const { stdin, lastFrame, frames } = render(<SessionPicker theme={defaultTuiTheme} sessions={chats} now={AT} columns={110} searchInside={searchInside} onResume={onResume} onCancel={() => {}} />);
    stdin.write("giraffe");
    await vi.waitFor(() => expect(frames.join("\n")).toMatch(/Search: giraffe▏ {2,}1 found, still looking/u));
    await vi.waitFor(() => expect(lastFrame()).toMatch(/Search: giraffe▏ {2,}2 found/u));
    const rows = rowLines(lastFrame() ?? "");
    expect(rows).toHaveLength(2);
    expect(rows[0]).toMatch(/^ *❯ draw a giraffe\s/u);
    expect(rows[1]).toContain("what is in tax.js?, in it: …the giraffe helper checks it.");
    expect(searchInside).toHaveBeenCalledTimes(1);
    stdin.write("\u001b[B");
    await vi.waitFor(() => expect(rowLines(lastFrame() ?? "")[1]).toMatch(/^ *❯/u));
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("chat-b0000001"));
  });

  it("says that it still looks before it says that no chat has the words", async () => {
    let answer: (found: ReadonlyMap<string, string>) => void = () => {};
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={[about("chat-a0000001", "fix the login")]} now={AT} columns={110} searchInside={() => new Promise((resolve) => { answer = resolve; })} onResume={() => {}} onCancel={() => {}} />);
    stdin.write("zebra");
    await vi.waitFor(() => expect(lastFrame()).toContain("Looking through what was said …"));
    await new Promise((resolve) => setTimeout(resolve, 300));
    answer(new Map());
    await vi.waitFor(() => expect(lastFrame()).toContain('Nothing found for "zebra". Try other words, or press Esc to see all again.'));
  });

  it("tells a chat and its copy apart without their ids", () => {
    const chats = [about("chat-a0000001", "fix the login"), about("fork-chat-a0000001-77", "fix the login"), about("fork-chat-a0000001-88", "fix the login", { current: true })];
    const rows = rowLines(render(<SessionPicker theme={defaultTuiTheme} sessions={chats} now={AT} columns={110} onResume={() => {}} onCancel={() => {}} />).lastFrame() ?? "");
    expect(rows.map((row) => row.trim().split(/\s{2,}/u).at(-1))).toEqual(["10m ago · 1 message", "10m ago · copy · 1 message", "this chat · copy · 1 message"]);
  });

  it("typing filters on the first message text", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    for (const ch of "retry") stdin.write(ch);
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toMatch(/Search: retry▏ +1 found/u);
      expect(frame).toContain("first question about the retry policy");
      expect(frame).not.toContain("launch planning");
    });
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("chat-3e9f0123-0000"));
  });

  it("a filter sent as one chunk is kept whole (fast typing or a paste)", async () => {
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={() => {}} />);
    stdin.write("launch");
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toMatch(/Search: launch▏ +1 found/u);
      expect(frame).toContain("launch planning for the beta");
      expect(frame).not.toContain("retry policy");
    });
  });

  it("a bracketed paste filters by its text and never types the paste markers", async () => {
    const ESC = String.fromCharCode(27);
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={() => {}} />);
    stdin.write(`${ESC}[200~retry policy${ESC}[201~`);
    await vi.waitFor(() => {
      const frame = lastFrame() ?? "";
      expect(frame).toMatch(/Search: retry policy▏ +1 found/u);
      expect(frame).toContain("first question about the retry policy");
    });
    expect(lastFrame() ?? "").not.toContain("200~");
    expect(lastFrame() ?? "").not.toContain("201~");
  });

  it("a digit typed right after a letter, before a re-render, goes into the filter", async () => {
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={() => {}} />);
    stdin.write("c");
    stdin.write("3");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: c3▏ +0 found/u));
  });

  it("backspaces delivered as one chunk erase that many characters", async () => {
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={() => {}} />);
    for (const ch of "chat-3e9f") stdin.write(ch);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: chat-3e9f▏ +1 found/u));
    stdin.write("\u007f\u007f\u007f");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: chat-3▏ +1 found/u));
  });

  it("a digit typed alone still quick-picks while the filter is empty", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write("2");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("chat-3e9f0123-0000"));
  });

  it("Esc closes the Ctrl+E peek first; a second Esc closes the picker", async () => {
    const ESC = String.fromCharCode(27);
    const CTRL_E = String.fromCharCode(5);
    const onCancel = vi.fn();
    const loadPeek = vi.fn(async () => [{ role: "user", text: "launch planning for the beta" }]);
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={onCancel} loadPeek={loadPeek} />);
    stdin.write(CTRL_E);
    await vi.waitFor(() => expect(lastFrame() ?? "").toContain("How this chat ends:"));
    stdin.write(ESC);
    await vi.waitFor(() => expect(lastFrame() ?? "").not.toContain("How this chat ends:"));
    expect(onCancel).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").toContain("Open a saved chat");
    stdin.write(ESC);
    await vi.waitFor(() => expect(onCancel).toHaveBeenCalledTimes(1));
  });
});

/**
 * TUI-B04 verify repair. HIGH-1: Ink subscribes `useInput` in a passive effect after each render, so a
 * key that lands right after a state change reaches the previous render's handler. Enter after a typed
 * filter resumed row 1 of the UNFILTERED list, and Esc right after Ctrl+E closed the whole picker. The
 * picker now reads its state from refs written by each key. Each test below writes the keys back to
 * back, with no wait between them, which is the window that made "typing filters on the first message
 * text" fail 3 of 12 runs.
 */
describe("keys written back to back act on the state the keys before them produced (TUI-B04 verify)", () => {
  const AT = Date.parse("2026-10-24T10:10:00Z");
  const audit: readonly ChatSessionSummary[] = [
    { id: "chat-47e1c0de-0000", turns: 0, createdAt: "2026-10-24T10:09:50Z", current: true },
    { id: "chat-0ca2beef-0000", turns: 1, createdAt: "2026-10-24T10:09:00Z", updatedAt: "2026-10-24T10:09:40Z", current: false, firstMessage: "launch planning for the beta" },
    { id: "chat-3e9f0123-0000", turns: 2, createdAt: "2026-10-24T10:07:00Z", updatedAt: "2026-10-24T10:08:00Z", current: false, firstMessage: "first question about the retry policy" }
  ];
  const ESC = String.fromCharCode(27);
  const settle = (): Promise<void> => new Promise((resolve) => setTimeout(resolve, 50));

  it("Enter right after a typed filter resumes the filtered row, not row 1 of the full list", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    for (const ch of "retry") stdin.write(ch);
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(onResume.mock.calls).toEqual([["chat-3e9f0123-0000"]]);
  });

  it("Enter right after a filter sent as one chunk resumes its only match", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write("retry");
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(onResume.mock.calls).toEqual([["chat-3e9f0123-0000"]]);
  });

  it("a move right after a typed filter, then Enter, stays inside the filtered rows", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    // Two rows, then `chat-` keeps both; the down arrow moves to row 2 and Enter resumes it.
    stdin.write("chat-");
    stdin.write(`${ESC}[B`);
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(onResume.mock.calls).toEqual([["chat-3e9f0123-0000"]]);
  });

  it("Esc right after Ctrl+E closes the peek, not the picker", async () => {
    const CTRL_E = String.fromCharCode(5);
    const onCancel = vi.fn();
    const loadPeek = vi.fn(async () => [{ role: "user", text: "launch planning for the beta" }]);
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={onCancel} loadPeek={loadPeek} />);
    stdin.write(CTRL_E);
    stdin.write(ESC);
    await settle();
    expect(onCancel).not.toHaveBeenCalled();
    expect(lastFrame() ?? "").not.toContain("How this chat ends:");
    expect(lastFrame() ?? "").toContain("Open a saved chat");
  });

  it("text and Enter delivered in one chunk filter, then resume the match", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write("retry\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalled());
    expect(onResume.mock.calls).toEqual([["chat-3e9f0123-0000"]]);
  });

  it("text and a backspace delivered in one chunk erase as keys", async () => {
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={() => {}} onCancel={() => {}} />);
    stdin.write("retrz\u007fy");
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: retry▏ +1 found/u));
  });

  it("a digit and Enter in one chunk quick-pick once, and nothing after the pick runs", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write("2\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalled());
    await settle();
    expect(onResume.mock.calls).toEqual([["chat-3e9f0123-0000"]]);
  });

  it("an Enter inside a bracketed paste is pasted text, never a resume", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write(`${ESC}[200~retry\rpolicy${ESC}[201~`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: retry policy▏ +1 found/u));
    await settle();
    expect(onResume).not.toHaveBeenCalled();
  });

  it("an Enter delivered alone inside a bracketed paste does not resume", async () => {
    const onResume = vi.fn();
    const { stdin, lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write(`${ESC}[200~`);
    stdin.write("retry");
    stdin.write("\r");
    stdin.write(`${ESC}[201~`);
    await vi.waitFor(() => expect(lastFrame() ?? "").toMatch(/Search: retry▏ +1 found/u));
    await settle();
    expect(onResume).not.toHaveBeenCalled();
    // After the paste, Enter is Enter again.
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("chat-3e9f0123-0000"));
  });

  it("a paste whose end marker never arrives stops counting as a paste after the input guard's gap", async () => {
    const onResume = vi.fn();
    const { stdin } = render(<SessionPicker theme={defaultTuiTheme} sessions={audit} now={AT} onResume={onResume} onCancel={() => {}} />);
    stdin.write(`${ESC}[200~`);
    await new Promise((resolve) => setTimeout(resolve, PASTE_STALE_MS + 200));
    stdin.write("\r");
    await vi.waitFor(() => expect(onResume).toHaveBeenCalledWith("chat-0ca2beef-0000"));
  });

  it("splitPickerChunk (pure): CR is Enter, BS and DEL erase, a line feed stays text", () => {
    expect(splitPickerChunk("launch")).toBeUndefined();
    expect(splitPickerChunk("\r")).toBeUndefined();
    expect(splitPickerChunk("ab\u007f\u0008\r")).toEqual([
      { kind: "text", text: "ab" },
      { kind: "erase" },
      { kind: "erase" },
      { kind: "enter" }
    ]);
    expect(splitPickerChunk("a\nb")).toBeUndefined();
  });
});

describe("rows the verify flagged (TUI-B04 verify LOW-4, MEDIUM-3)", () => {
  const AT = Date.parse("2026-10-24T10:10:00Z");

  it("in a narrow window the number of messages goes first, and the open chat is still named", () => {
    const rows = sessionPickerRowTexts([
      { id: "chat-aaaa0000", turns: 1, createdAt: "2026-10-24T10:00:00Z", current: false, firstMessage: "another conversation" },
      { id: "chat-bbbb0000", turns: 3, createdAt: "2026-10-24T10:00:00Z", current: true, firstMessage: "a current conversation" }
    ], 40, AT);
    expect(rows.map(({ more }) => more)).toEqual(["10m ago", "this chat"]);
    // Every row fits the 40 columns: two on each side, the mark, and two between the columns.
    for (const row of rows) expect(Array.from(`❯ ${row.summary}  ${row.more}`).length + 4).toBeLessThanOrEqual(40);
  });

  it("shows server-reported usage without turning an unknown turn count into zero", () => {
    const hosted: readonly ChatSessionSummary[] = [
      { id: "conv-untitled-0001", turns: 0, turnsUnknown: true, createdAt: "2026-10-24T10:00:00Z", current: false, usage: { totalTokens: 1200, costUsd: 0.0123, costPriced: true } },
      { id: "conv-titled-0002", turns: 0, turnsUnknown: true, createdAt: "2026-10-24T09:00:00Z", current: false, title: "Release notes" }
    ];
    const onResume = vi.fn();
    const { lastFrame } = render(<SessionPicker theme={defaultTuiTheme} sessions={hosted} now={AT} columns={80} onResume={onResume} onCancel={() => {}} />);
    const frame = lastFrame() ?? "";
    expect(frame).toContain("(no message text)");
    expect(frame).toContain("1,200 tokens");
    expect(frame).toContain("~$0.0123");
    expect(frame).toContain("Release notes");
    expect(frame).not.toContain("0 messages");
    expect(frame).not.toContain("no saved chats yet");
  });
});
